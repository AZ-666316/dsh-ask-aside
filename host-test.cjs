/**
 * dsh-ask-aside 宿主半测试（不需要 DSH、不发网络请求）。
 *
 *   node host-test.cjs
 *
 * 覆盖：
 *   1. 路由能被 webServer 注册（status / map / release）
 *   2. `POST /map` 落盘映射（原子写、字段齐全）
 *   3. `POST /release` 把 id 记进 released，且 `GET /map` 能读回；幂等
 *   4. 换侧线（再 `POST /map`）时 released 不被抹掉（用户对某条会话的决定）
 *   5. 安全边界：跨站 403、非 JSON 415、坏 id 400；没有映射时释放是幂等成功
 */
'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pathToFileURL } = require('node:url')

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ask-aside-host-'))
  process.env.DSH_HOME = home

  const routes = []
  const ctx = {
    effect(run) { run(); return () => {} },
    webServer: {
      register(route) { routes.push(route); return () => {} }
    }
  }

  const plugin = await import(pathToFileURL(path.join(__dirname, 'index.js')).href)
  assert.strictEqual(plugin.name, 'dsh-ask-aside')
  assert.deepStrictEqual(Array.from(plugin.inject), ['webServer'])
  plugin.apply(ctx)
  assert.strictEqual(routes.length, 1, '应当注册一条 prefix 路由')
  assert.strictEqual(routes[0].kind, 'prefix')
  assert.strictEqual(routes[0].path, '/dsh-ask-aside/api')
  const handler = routes[0].handler

  function request(method, url, body, headers) {
    const req = new Readable({ read() {} })
    req.method = method
    req.url = url
    req.headers = headers === undefined ? {} : headers
    if (body !== undefined) req.push(JSON.stringify(body))
    req.push(null)
    return req
  }

  async function call(method, url, body, headers) {
    const merged = headers === undefined ? {} : headers
    if (body !== undefined && merged['content-type'] === undefined) merged['content-type'] = 'application/json'
    const res = {
      status: 0,
      headers: null,
      body: '',
      writeHead(status, headerMap) { this.status = status; this.headers = headerMap },
      end(chunk) { if (chunk !== undefined) this.body += String(chunk) }
    }
    await handler(request(method, url, body, merged), res)
    let json = null
    try { json = JSON.parse(res.body) } catch (error) { json = null }
    return { status: res.status, headers: res.headers, json, text: res.body }
  }

  /* ---- 1. status ---- */
  {
    const out = await call('GET', '/dsh-ask-aside/api/status')
    assert.strictEqual(out.status, 200)
    assert.strictEqual(out.json.ok, true)
    assert.strictEqual(out.json.name, 'dsh-ask-aside')
    assert.strictEqual(out.headers['cache-control'], 'no-store')
  }

  /* ---- 2. POST /map 落盘 ---- */
  {
    const out = await call('POST', '/dsh-ask-aside/api/map', { parent: 'p1', side: 's1', strategy: 'inherit' })
    assert.strictEqual(out.status, 200)
    assert.strictEqual(out.json.ok, true)
    assert.strictEqual(out.json.entry.side, 's1')
    assert.strictEqual(out.json.entry.strategy, 'inherit')
    assert.ok(out.json.entry.at > 0)

    const file = path.join(home, 'dsh-ask-aside-map.json')
    assert.ok(fs.existsSync(file), '映射应当原子写进 <DSH_HOME>/dsh-ask-aside-map.json')
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.strictEqual(disk.p1.side, 's1')

    const read = await call('GET', '/dsh-ask-aside/api/map')
    assert.strictEqual(read.status, 200)
    assert.strictEqual(read.json.map.p1.side, 's1')
  }

  /* ---- 3. POST /release 记进 released ---- */
  {
    const out = await call('POST', '/dsh-ask-aside/api/release', { parent: 'p1', side: 's1' })
    assert.strictEqual(out.status, 200)
    assert.strictEqual(out.json.ok, true)
    assert.deepStrictEqual(Array.from(out.json.map.p1.released), ['s1'], '释放标记应当回给客户端')

    const read = await call('GET', '/dsh-ask-aside/api/map')
    assert.deepStrictEqual(Array.from(read.json.map.p1.released), ['s1'], '释放标记应当落盘')
    // 幂等：再点一次不多一条
    const again = await call('POST', '/dsh-ask-aside/api/release', { parent: 'p1', side: 's1' })
    assert.deepStrictEqual(Array.from(again.json.map.p1.released), ['s1'])
  }

  /* ---- 4. 换侧线不撤销释放 ---- */
  {
    const out = await call('POST', '/dsh-ask-aside/api/map', { parent: 'p1', side: 's2', strategy: 'quote' })
    assert.strictEqual(out.json.entry.side, 's2')
    assert.strictEqual(out.json.entry.strategy, 'quote')
    assert.deepStrictEqual(Array.from(out.json.entry.retired), ['s1'], '老侧线应当进 retired')
    assert.deepStrictEqual(Array.from(out.json.entry.released), ['s1'], 'released 不该被换侧线抹掉')

    const released = await call('POST', '/dsh-ask-aside/api/release', { parent: 'p1', side: 's2' })
    assert.deepStrictEqual(Array.from(released.json.map.p1.released), ['s1', 's2'])

    // 宿主侧兜底：已经「留在列表」的旁支，即使别的客户端（旧映射）请求 retire 也不归档。
    const retired = await call('POST', '/dsh-ask-aside/api/side', { sessionId: 's1', action: 'retire' })
    assert.strictEqual(retired.status, 200)
    assert.strictEqual(retired.json.ok, true)
    assert.strictEqual(retired.json.skipped, 'released')
    assert.strictEqual(retired.json.archived, false)
    const stillThere = await call('GET', '/dsh-ask-aside/api/map')
    assert.deepStrictEqual(Array.from(stillThere.json.map.p1.released), ['s1', 's2'], '不归档也不清映射')
  }

  /* ---- 5. 安全边界与无映射释放 ---- */
  {
    // 跨站：Origin 和 Host 对不上 → 403，且不落盘。
    const crossSite = await call('POST', '/dsh-ask-aside/api/release',
      { parent: 'p1', side: 's1' },
      { origin: 'https://evil.example', host: '127.0.0.1:1234' })
    assert.strictEqual(crossSite.status, 403)
    assert.strictEqual(crossSite.json.error, 'cross-origin-forbidden')

    // 非 JSON：text/plain 是跨站简单请求的免预检挡箭牌 → 415。
    const notJson = await call('POST', '/dsh-ask-aside/api/release',
      { parent: 'p1', side: 's1' },
      { 'content-type': 'text/plain' })
    assert.strictEqual(notJson.status, 415)
    assert.strictEqual(notJson.json.error, 'json-required')

    // 坏 id：含引号/大括号（会拼进 CSS 选择器）→ 400。
    const badId = await call('POST', '/dsh-ask-aside/api/release', { parent: 'p1', side: 's"1}' })
    assert.strictEqual(badId.status, 400)
    assert.strictEqual(badId.json.error, 'invalid-session-id')

    // 没有映射时释放：本来就没藏，幂等成功，且不凭空造条目。
    const orphan = await call('POST', '/dsh-ask-aside/api/release', { parent: 'nobody', side: 'ghost' })
    assert.strictEqual(orphan.status, 200)
    assert.strictEqual(orphan.json.ok, true)
    assert.deepStrictEqual(Array.from(Object.keys(orphan.json.map)), ['p1'], '不该凭空造映射条目')

    // 空 JSON body：缺 parent/side → 400（注意不是 415：content-type 已经是 JSON 了）。
    const badJson = await call('POST', '/dsh-ask-aside/api/release', {})
    assert.strictEqual(badJson.status, 400, '缺参数应当 400')
    assert.strictEqual(badJson.json.error, 'invalid-session-id')
  }

  fs.rmSync(home, { recursive: true, force: true })
  console.log('HOST TEST OK — 映射落盘 / 释放标记 / 换侧线保留释放 / 安全边界 全部通过')
}

main().catch((error) => {
  console.error('HOST TEST FAILED')
  console.error(error)
  process.exit(1)
})
