import iconv from 'iconv-lite'
import QQWryPacker from './packer.js'

// 记录区里每条记录至少占 8 字节（endIP 4 字节 + 指向归属地信息的重定向 4 字节），
// 所以每合并掉一条记录，记录区至少缩小 8 字节
const MIN_BYTES_PER_RECORD = 8

const ipToInt = (ip) => {
  const [a, b, c, d] = ip.split('.')
  return ((Number(a) << 24) | (Number(b) << 16) | (Number(c) << 8) | Number(d)) >>> 0
}

const intToIP = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')

const feed = (packer, records) => {
  for (const { startIp, endIp, geo, isp } of records) {
    packer.insert(startIp, endIp, geo, isp)
  }
  return packer
}

// 按 GBK 编码后的长度（含结尾的 0x00）
const stringBytes = (text) => iconv.encode(text, 'gbk').length + 1

// 执行"相邻同归属地"合并，每次都挑代价最小的一对，直到累计省下的字节数达到 needBytes
// （且合并数不少于 minMerges）为止，返回合并后的记录列表。
// 合并后的段沿用成员里 IP 数最多的那个 area（并列时取左侧的），归属地始终不变；
// 代价 = 因此 area 与原始值不同的 IP 数（之前被改写、这次恰好恢复的不计）。
const mergeSmallestRanges = (records, { convert, needBytes, minMerges }) => {
  const n = records.length
  const start = new Float64Array(n)
  const end = new Float64Array(n)
  const ips = new Float64Array(n)       // 该段当前覆盖的 IP 数
  const area = new Int32Array(n)        // 该段当前报告的 area
  const matching = new Float64Array(n)  // 其中原始 area 与当前 area 相同的 IP 数
  const originals = new Array(n)        // 合并过的段：Map(原始 area -> IP 数)；未合并的段为空
  const location = new Int32Array(n)
  const prev = new Int32Array(n)
  const next = new Int32Array(n)
  const version = new Int32Array(n)
  const merged = new Uint8Array(n)

  // 以下几张表用来在合并时算出记录区实际缩小了多少字节（落盘规则见 QQWryPacker._createRecord）
  const textIds = new Map()             // 转换后的文本 -> 编号
  const sources = []                    // 编号 -> 对应的源文本（合并出的记录要用源文本重新喂给 packer）
  const textLengths = []                // 编号 -> 落盘字节数
  const comboIds = new Map()            // 归属地编号 * 2^32 + area编号 -> 组合编号
  const comboCounts = []                // 组合编号 -> 当前还有多少条记录
  const comboUses = []                  // 文本编号 -> 还有多少个组合在用这个文本
  const textId = (text, source) => {
    let id = textIds.get(text)
    if (id === undefined) {
      id = sources.length
      textIds.set(text, id)
      sources.push(source)
      textLengths.push(stringBytes(text))
      comboUses.push(0)
    }
    return id
  }

  let coveredIPs = 0
  for (let i = 0; i < n; i++) {
    const { startIp, endIp, geo, isp } = records[i]
    const ispText = isp || 'CZ88.NET'
    const loc = textId(convert(geo), geo)
    const are = textId(convert(ispText), ispText)
    const comboKey = loc * 4294967296 + are
    let combo = comboIds.get(comboKey)
    if (combo === undefined) {
      combo = comboCounts.length
      comboIds.set(comboKey, combo)
      comboCounts.push(0)
      comboUses[loc]++
      if (are !== loc) {
        comboUses[are]++
      }
    }
    comboCounts[combo]++
    start[i] = ipToInt(startIp)
    end[i] = ipToInt(endIp)
    ips[i] = end[i] - start[i] + 1
    matching[i] = ips[i]
    coveredIPs += ips[i]
    location[i] = loc
    area[i] = are
    prev[i] = i - 1
    next[i] = i + 1
  }
  if (n > 0) {
    next[n - 1] = -1
  }

  // 该段里原始 area 为 text 的 IP 数
  const originalCount = (node, text) => {
    const histogram = originals[node]
    return histogram ? (histogram.get(text) || 0) : (area[node] === text ? ips[node] : 0)
  }

  // 两段合并后沿用的 area：两边成员里 IP 数最多的原始 area，并列时取左段当前的 area
  const keptArea = (a, b) => {
    let kept = area[a]
    let most = originalCount(a, kept) + originalCount(b, kept)
    const consider = (text) => {
      const count = originalCount(a, text) + originalCount(b, text)
      if (count > most) {
        kept = text
        most = count
      }
    }
    consider(area[b])
    if (originals[a]) {
      for (const text of originals[a].keys()) consider(text)
    }
    if (originals[b]) {
      for (const text of originals[b].keys()) consider(text)
    }
    return kept
  }

  // 两段合并后，area 与原始值不同的 IP 数的增量；不能合并时返回 -1
  const mergeCost = (a, b) => {
    if (location[a] !== location[b] || end[a] + 1 !== start[b]) {
      return -1
    }
    const kept = keptArea(a, b)
    return ips[a] + ips[b] - originalCount(a, kept) - originalCount(b, kept)
      - (ips[a] - matching[a]) - (ips[b] - matching[b])
  }

  // 小顶堆，按 (代价, 起始IP) 排序。条目记录了双方的版本号，段一旦被合并过，旧条目即作废
  let heapSize = 0
  let cost = new Float64Array(n + 16)
  let heapA = new Int32Array(cost.length)
  let heapB = new Int32Array(cost.length)
  let versionA = new Int32Array(cost.length)
  let versionB = new Int32Array(cost.length)

  const comesFirst = (i, j) =>
    cost[i] < cost[j] || (cost[i] === cost[j] && start[heapA[i]] < start[heapA[j]])

  const swap = (i, j) => {
    let tmp = cost[i]; cost[i] = cost[j]; cost[j] = tmp
    let t = heapA[i]; heapA[i] = heapA[j]; heapA[j] = t
    t = heapB[i]; heapB[i] = heapB[j]; heapB[j] = t
    t = versionA[i]; versionA[i] = versionA[j]; versionA[j] = t
    t = versionB[i]; versionB[i] = versionB[j]; versionB[j] = t
  }

  const push = (a, b) => {
    const c = mergeCost(a, b)
    if (c < 0) {
      return
    }
    if (heapSize === cost.length) {
      const grow = (old, Type) => {
        const next = new Type(old.length * 2)
        next.set(old)
        return next
      }
      cost = grow(cost, Float64Array)
      heapA = grow(heapA, Int32Array)
      heapB = grow(heapB, Int32Array)
      versionA = grow(versionA, Int32Array)
      versionB = grow(versionB, Int32Array)
    }
    let i = heapSize++
    cost[i] = c
    heapA[i] = a
    heapB[i] = b
    versionA[i] = version[a]
    versionB[i] = version[b]
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!comesFirst(i, parent)) {
        break
      }
      swap(i, parent)
      i = parent
    }
  }

  const pop = () => {
    const top = { cost: cost[0], a: heapA[0], b: heapB[0], versionA: versionA[0], versionB: versionB[0] }
    heapSize--
    if (heapSize > 0) {
      cost[0] = cost[heapSize]
      heapA[0] = heapA[heapSize]
      heapB[0] = heapB[heapSize]
      versionA[0] = versionA[heapSize]
      versionB[0] = versionB[heapSize]
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let smallest = i
        if (l < heapSize && comesFirst(l, smallest)) smallest = l
        if (r < heapSize && comesFirst(r, smallest)) smallest = r
        if (smallest === i) {
          break
        }
        swap(i, smallest)
        i = smallest
      }
    }
    return top
  }

  for (let i = 0; i + 1 < n; i++) {
    push(i, i + 1)
  }

  let merges = 0
  let changedIPs = 0
  let savedBytes = 0
  while ((savedBytes < needBytes || merges < minMerges) && heapSize > 0) {
    const { a, b, cost: changed, versionA: va, versionB: vb } = pop()
    // 弹出后双方都没有再被合并过，才是仍然有效的一对
    if (va !== version[a] || vb !== version[b]) {
      continue
    }

    const kept = keptArea(a, b)

    // 两条记录并成一条：area 没被沿用的组合各少一条记录（两边 area 相同时是同一个组合少一条）；
    // 若某个组合因此一条不剩，记录区里它的归属地信息也随之消失
    const drop = (droppedArea) => {
      if (--comboCounts[comboIds.get(location[a] * 4294967296 + droppedArea)] > 0) {
        savedBytes += MIN_BYTES_PER_RECORD
        return
      }
      const shared = (text) => comboUses[text] > 1
      // 仍被别的组合使用的文本改由那个组合自己落盘，所以只省下重定向的 4 字节
      const locationPart = shared(location[a]) ? 4 : textLengths[location[a]]
      const areaPart = droppedArea === location[a] || shared(droppedArea) ? 4 : textLengths[droppedArea]
      savedBytes += 4 + locationPart + areaPart
      comboUses[location[a]]--
      if (droppedArea !== location[a]) {
        comboUses[droppedArea]--
      }
    }
    if (area[a] === area[b]) {
      drop(area[a])
    } else {
      if (area[a] !== kept) {
        drop(area[a])
      }
      if (area[b] !== kept) {
        drop(area[b])
      }
    }

    // 记录合并后各原始 area 的 IP 分布
    if (!originals[a]) {
      originals[a] = new Map([[area[a], ips[a]]])
    }
    if (originals[b]) {
      for (const [text, count] of originals[b]) {
        originals[a].set(text, (originals[a].get(text) || 0) + count)
      }
    } else {
      originals[a].set(area[b], (originals[a].get(area[b]) || 0) + ips[b])
    }
    changedIPs += changed
    ips[a] += ips[b]
    area[a] = kept
    matching[a] = originals[a].get(kept) || 0
    end[a] = end[b]
    merged[a] = 1

    // 从链表里摘掉 b，重新登记 a 与两侧邻居的合并候选
    next[a] = next[b]
    if (next[a] !== -1) {
      prev[next[a]] = a
    }
    version[a]++
    version[b]++
    merges++
    if (prev[a] !== -1) {
      push(prev[a], a)
    }
    if (next[a] !== -1) {
      push(a, next[a])
    }
  }

  const output = []
  for (let i = 0; i !== -1; i = next[i]) {
    output.push(merged[i]
      ? { startIp: records[i].startIp, endIp: intToIP(end[i]), geo: records[i].geo, isp: sources[area[i]] }
      : records[i])
  }

  return { records: output, merges, changedIPs, coveredIPs, savedBytes }
}

// 把记录打包成 qqwry 数据。记录区放不下时，合并相邻且归属地相同的最小 IP 段，
// 直到刚好放得下为止；返回 compaction 统计信息（未触发合并时为 null）
export const packRecords = (records, textConverter = null) => {
  // 每条记录都要转换两次文本，而去重后的文本只有十几万个
  const cache = new Map()
  const convert = (text) => {
    let result = cache.get(text)
    if (result === undefined) {
      result = textConverter ? textConverter(text) : text
      cache.set(text, result)
    }
    return result
  }

  const limit = QQWryPacker.RECORD_AREA_LIMIT
  const measure = (list) =>
    feed(new QQWryPacker(convert, { dryRun: true }), list).recordAreaSize

  let size = measure(records)
  let list = records
  let compaction = null

  if (size > limit) {
    const sizeBefore = size
    let minMerges = 0
    let stats

    for (;;) {
      stats = mergeSmallestRanges(records, { convert, needBytes: sizeBefore - limit, minMerges })
      size = measure(stats.records)
      if (size <= limit) {
        break
      }
      if (stats.merges < minMerges) {
        throw new Error(
          `Offset overflow: record area is still ${size} bytes after merging all ` +
          `${stats.merges} mergeable adjacent ranges (limit ${limit} bytes). ` +
          'The dataset no longer fits the qqwry.dat format.'
        )
      }
      // 合并时估算的节省量与实际计量有出入时，按每次合并至少省 8 字节保守追加
      minMerges = stats.merges + Math.ceil((size - limit) / MIN_BYTES_PER_RECORD)
    }

    compaction = {
      merges: stats.merges,
      changedIPs: stats.changedIPs,
      coveredIPs: stats.coveredIPs,
      savedBytes: stats.savedBytes,
      sizeBefore,
      sizeAfter: size
    }
    list = stats.records
  }

  return { buffer: feed(new QQWryPacker(convert), list).build(), compaction }
}
