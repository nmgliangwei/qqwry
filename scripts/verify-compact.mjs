// 验证脚本：模拟"记录区超出 qqwry 格式上限"，检查 src/pack.js 合并相邻 IP 段后的结果。
// 检查项：记录区不超限、合并时估算的节省量与实际一致、各段归属地不变、
//         只有被并入段的 area 改变且与统计数字一致、lib-qqwry 可正常读取。
// 用法: node scripts/verify-compact.mjs [源dat文件] [上限字节数(十进制)] [--s2t]
//       上限缺省为模拟 2026-12-18 那次超限的缺口；--s2t 按繁体版流程处理
import fs from 'fs'
import iconv from 'iconv-lite'
import libqqwry from 'lib-qqwry'
import OpenCC from 'opencc-js'
import QQWryPacker from '../src/packer.js'
import { packRecords } from '../src/pack.js'

const src = process.argv[2] || './qqwry.dat'

// ---------- 1. 解析源文件 ----------
const parseQQWry = (file) => {
  const buf = fs.readFileSync(file)
  const indexStart = buf.readUInt32LE(0)
  const indexEnd = buf.readUInt32LE(4)
  const readCString = (offset) => {
    let end = offset
    while (buf[end] !== 0) end++
    return iconv.decode(buf.subarray(offset, end), 'gbk')
  }
  const read3 = (p) => buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
  const readArea = (p) => (buf[p] === 2 ? readCString(read3(p + 1)) : readCString(p))
  const readRecord = (offset) => {
    const endIP = buf.readUInt32LE(offset)
    let p = offset + 4
    let country, area
    const m1 = buf[p]
    if (m1 === 1) {
      const target = read3(p + 1)
      const t = buf[target]
      if (t === 2) {
        country = readCString(read3(target + 1))
        area = readArea(target + 4)
      } else {
        country = readCString(target)
        let e = target
        while (buf[e] !== 0) e++
        area = readArea(e + 1)
      }
    } else if (m1 === 2) {
      country = readCString(read3(p + 1))
      area = readArea(p + 4)
    } else {
      country = readCString(p)
      let e = p
      while (buf[e] !== 0) e++
      area = readArea(e + 1)
    }
    return { endIP, country, area }
  }
  const records = []
  for (let off = indexStart; off <= indexEnd; off += 7) {
    const startIP = buf.readUInt32LE(off)
    const { endIP, country, area } = readRecord(read3(off + 4))
    records.push({ startIP, endIP, country, area })
  }
  return { records, recordArea: indexStart - 8, fileSize: buf.length }
}

const intToIP = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')

const source = parseQQWry(src)
const records = source.records.map(r => ({
  startIp: intToIP(r.startIP), endIp: intToIP(r.endIP), geo: r.country, isp: r.area
}))
console.log(`源文件: ${src}  记录数=${records.length} 记录区=${source.recordArea}`)

// --s2t: 按繁体版的真实流程处理（源文件是简体，打包时转换成繁体），期望值也做同样的转换
const useS2t = process.argv.includes('--s2t')
const toTw = useS2t ? OpenCC.Converter({ from: 'cn', to: 'tw' }) : (text) => text
const expected = new Map()
const text = (s) => {
  if (!expected.has(s)) expected.set(s, toTw(s))
  return expected.get(s)
}

// ---------- 2. 调低上限，强制触发合并 ----------
const realLimit = QQWryPacker.RECORD_AREA_LIMIT
const requested = process.argv.slice(3).find(arg => /^\d+$/.test(arg))
const limit = Number(requested) || Math.min(realLimit, source.recordArea - 920666)
QQWryPacker.RECORD_AREA_LIMIT = limit

const t0 = Date.now()
const { buffer, compaction } = packRecords(records, useS2t ? toTw : null)
QQWryPacker.RECORD_AREA_LIMIT = realLimit
const outFile = './temp/verify-compact.dat'
fs.mkdirSync('./temp', { recursive: true })
fs.writeFileSync(outFile, buffer)
const newRecordArea = buffer.readUInt32LE(0) - 8
console.log(`上限调为 ${limit}，合并后记录区=${newRecordArea} 总大小=${buffer.length} 耗时 ${Date.now() - t0}ms`)
if (!compaction) {
  console.error('✗ 未触发合并，请调低上限')
  process.exit(1)
}
console.log(`合并统计: ${JSON.stringify(compaction)}`)

let failed = false
const check = (ok, message) => {
  console.log(`${ok ? '✓' : '✗'} ${message}`)
  if (!ok) failed = true
}

check(newRecordArea <= limit, `记录区 ${newRecordArea} <= 上限 ${limit}`)
check(newRecordArea <= limit + 8 * 1 && compaction.savedBytes === compaction.sizeBefore - compaction.sizeAfter,
  `合并时估算的节省量 ${compaction.savedBytes} 与实际 ${compaction.sizeBefore - compaction.sizeAfter} 一致`)
check(buffer.length === 8 + newRecordArea + (records.length - compaction.merges) * 7, '文件大小与记录数相符')

// ---------- 3. 每条源段都落在同一段合并后的记录里，被合并的段必须首尾相接、归属地一致 ----------
const srcRecords = source.records
const merged = parseQQWry(outFile).records
let i = 0
let j = -1
let changedIPs = 0
let insideOk = true
let tileOk = true
let locationOk = true
const outIndexOf = new Int32Array(srcRecords.length) // 源段 -> 合并后所在段
for (i = 0; i < srcRecords.length; i++) {
  while (j + 1 < merged.length && merged[j + 1].startIP <= srcRecords[i].startIP) j++
  const m = merged[j]
  const inside = m && srcRecords[i].endIP <= m.endIP
  if (!inside) insideOk = false
  // 同一段合并后记录内的源段必须首尾相接
  if (inside && i > 0 && outIndexOf[i - 1] === j) {
    if (srcRecords[i - 1].endIP + 1 !== srcRecords[i].startIP) tileOk = false
  }
  if (inside && text(srcRecords[i].country) !== m.country) locationOk = false
  if (inside && text(srcRecords[i].area) !== m.area) changedIPs += srcRecords[i].endIP - srcRecords[i].startIP + 1
  outIndexOf[i] = j
}
const covered = (list) => list.reduce((sum, r) => sum + r.endIP - r.startIP + 1, 0)
check(insideOk && covered(srcRecords) === covered(merged), `${merged.length} 段覆盖的 IP 范围与源文件一致`)
check(tileOk, '被合并的源段均首尾相接')
check(locationOk, '全部 IP 的归属地(country)不变')
check(changedIPs === compaction.changedIPs, `area 被改写的 IP 数 ${changedIPs} 与统计一致`)
check(merged.length === srcRecords.length - compaction.merges, `记录数 ${srcRecords.length} - ${compaction.merges} = ${merged.length}`)

// ---------- 4. lib-qqwry 读取：全量遍历 + 抽样查询与源文件对照 ----------
// 逐段用各自的起始 IP 查询：源数据里有个别相互嵌套的段，按"上一段末尾 + 1"步进会跳过它们
const qqwryOut = libqqwry(true, outFile)
let count = 0
let walkOk = true
for (let k = 0; k < merged.length; k++) {
  const data = qqwryOut.searchIPScope(intToIP(merged[k].startIP), intToIP(merged[k].startIP))[0]
  if (data.Country !== merged[k].country || data.Area !== merged[k].area || data.endInt !== merged[k].endIP) walkOk = false
  count++
}
check(walkOk && count === merged.length, `lib-qqwry 遍历: ${count} 段，逐段 (endIP, country, area) 与解析结果一致`)

const qqwrySrc = libqqwry(true, src)
let lookupOk = true
const samples = Math.min(srcRecords.length * 3, 300000)
for (let k = 0; k < samples; k++) {
  const r = srcRecords[k % srcRecords.length]
  const ipInt = r.startIP + Math.floor((r.endIP - r.startIP + 1) * ((k * 0.6180339887498949) % 1))
  const ipText = intToIP(ipInt)
  const expectedArea = merged[outIndexOf[k % srcRecords.length]].area
  if (qqwrySrc.searchIP(ipText).Country !== r.country) lookupOk = false
  const hit = qqwryOut.searchIP(ipText)
  if (hit.Country !== text(r.country) || hit.Area !== expectedArea) lookupOk = false
}
check(lookupOk, `lib-qqwry 抽样查询 ${samples} 次: country 与源文件一致，area 与合并后的段一致`)

console.log(failed ? '✗ 验证失败' : '✓ 全部通过')
if (failed) process.exit(1)
