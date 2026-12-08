/**
 * 외부채널 데일리 가격 수집기 (지그재그 / 에이블리 / 11번가) — v5
 * 시트: '외부채널_데일리 가격 시트' / B열=날짜 / 2행=채널 / 3행=라벨(1통, 1+1, 4통)
 * 설정: 프로젝트 설정 → 스크립트 속성 → ST11_KEY (11번가 오픈API 키)  ※ 키는 코드에 넣지 않음
 * 실행: installDailyTrigger() 1회 실행 → 매일 오전 9시대 updatePrices 자동 실행
 */
const SHEET_NAME = '외부채널_데일리 가격 시트';
const DATE_COL = 2, CHANNEL_ROW = 2, LABEL_ROW = 3;
const MIN_VALID_PRICE = 10000, MAX_VALID_PRICE = 999999;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

const PRODUCTS = [
  { channel: '지그재그', label: '1통', nameKey: 'x 1통' },
  { channel: '지그재그', label: '1+1', nameKey: 'x 2통' },
  { channel: '지그재그', label: '4통', nameKey: 'x 4통' },
  { channel: '에이블리', label: '1통', url: 'https://m.a-bly.com/goods/14629068' },
  { channel: '에이블리', label: '1+1', url: 'https://m.a-bly.com/goods/60149687' },
  { channel: '에이블리', label: '4통', url: 'https://m.a-bly.com/goods/63688783' },
  { channel: '11번가', label: '1통', url: 'https://www.11st.co.kr/products/9075133681' },
  { channel: '11번가', label: '1+1', url: 'https://www.11st.co.kr/products/2833159828' },
  { channel: '11번가', label: '4통', url: 'https://www.11st.co.kr/products/9169644418' },
];

// ══════════════ 메인 ══════════════
function updatePrices() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sh) throw new Error(`'${SHEET_NAME}' 탭을 찾을 수 없습니다.`);
  const row = findDateRow_(sh, new Date());
  PRODUCTS.forEach((p, i) => {
    try {
      const col = findColumn_(sh, p.channel, p.label);
      if (i > 0 && p.url) Utilities.sleep(1500);
      const price = fetchPrice_(p);
      if (!price) { Logger.log(`❌ [${p.channel}-${p.label}] 가격 추출 실패`); return; }
      sh.getRange(row, col).setValue(price);
      Logger.log(`✅ [${p.channel}-${p.label}] ${price}원 → ${sh.getRange(row, col).getA1Notation()}`);
    } catch (e) { Logger.log(`❌ [${p.channel}-${p.label}] ${e}`); }
  });
}

// 시트 안 건드리고 수집만 테스트
function testScrapeOnly() {
  PRODUCTS.forEach(p => {
    try { Logger.log(`[${p.channel}-${p.label}] ${fetchPrice_(p)}원`); }
    catch (e) { Logger.log(`[${p.channel}-${p.label}] 오류: ${e}`); }
  });
}

// 1회 실행: 기존 트리거 정리 후 매일 9시대 실행 등록
function installDailyTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'updatePrices').forEach(ScriptApp.deleteTrigger);
  ScriptApp.newTrigger('updatePrices').timeBased().everyDays(1).atHour(9).create();
}

function fetchPrice_(p) {
  if (p.channel === '지그재그') return fetchZigzag_(p.nameKey);
  if (p.channel === '에이블리') return fetchAbly_(p.url);
  return fetch11st_(p.url);
}

// ══════════════ 시트 유틸 ══════════════
function findDateRow_(sh, date) {
  const want = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  const vals = sh.getRange(1, DATE_COL, sh.getLastRow(), 1).getValues();
  let lastRow = LABEL_ROW;
  for (let i = LABEL_ROW; i < vals.length; i++) {
    const c = vals[i][0];
    if (!c) continue;
    lastRow = i + 1;
    const n = c instanceof Date ? [c.getFullYear(), c.getMonth() + 1, c.getDate()]
                                : (String(c).match(/\d+/g) || []).slice(0, 3).map(Number);
    if (n.length === 3 && n.every((v, k) => v === want[k])) return i + 1;
  }
  const row = lastRow + 1;
  sh.getRange(row, DATE_COL).setNumberFormat('yyyy-MM-dd').setValue(new Date(want[0], want[1] - 1, want[2]));
  Logger.log(`오늘 날짜 행 생성: B${row}`);
  return row;
}

function findColumn_(sh, channel, label) {
  const lastCol = sh.getLastColumn();
  const chRow = sh.getRange(CHANNEL_ROW, 1, 1, lastCol).getValues()[0];
  const lbRow = sh.getRange(LABEL_ROW, 1, 1, lastCol).getValues()[0];
  const norm = s => String(s || '').replace(/[\s\[\]]/g, '');
  let ch = '';
  for (let i = 0; i < lastCol; i++) {
    if (String(chRow[i] || '').trim()) ch = String(chRow[i]).trim(); // 병합셀 forward-fill
    if (ch === channel && norm(lbRow[i]) === norm(label)) return i + 1;
  }
  throw new Error(`열을 찾지 못함: 채널='${channel}', 라벨='${label}'`);
}

// ══════════════ HTTP (기본 → 실패 시 Human 폴백) ══════════════
function getHtml_(url, mobile) {
  const ua = mobile ? UA_M : UA;
  try {
    const r = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': ua, 'Accept-Language': 'ko-KR,ko;q=0.9', 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    const html = r.getContentText();
    if (r.getResponseCode() < 400 && html.length > 1000) return html;
    Logger.log(`  기본 접속 실패(HTTP ${r.getResponseCode()}) → Human 세션 재시도: ${url}`);
  } catch (e) { Logger.log(`  기본 접속 오류(${e}) → Human 세션 재시도`); }

  const origin = url.match(/^https?:\/\/[^\/]+/)[0];
  const h = Human(ua);
  h.get(origin + '/');
  const r = h.get(url);
  if (r.getResponseCode() >= 400) throw new Error(`HTTP ${r.getResponseCode()} (Human 재시도 후에도 실패) ${url}`);
  return r.getContentText();
}

function Human(ua) {
  const jar = {};
  let last = '';
  const sleep = (a, b) => Utilities.sleep(a + Math.random() * (b - a));
  function save(res) {
    let sc = res.getAllHeaders()['Set-Cookie'] || [];
    if (typeof sc === 'string') sc = [sc];
    sc.forEach(c => { const kv = c.split(';')[0]; jar[kv.split('=')[0]] = kv; });
  }
  function req(url, tries) {
    sleep(800, 2500);
    const headers = { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8', 'Cookie': Object.values(jar).join('; ') };
    if (last) headers['Referer'] = last;
    const res = UrlFetchApp.fetch(url, { headers, muteHttpExceptions: true, followRedirects: false });
    save(res);
    const code = res.getResponseCode();
    if (code >= 300 && code < 400) {
      let loc = [].concat(res.getAllHeaders()['Location'])[0];
      if (loc.charAt(0) === '/') loc = url.match(/^https?:\/\/[^\/]+/)[0] + loc;
      last = url; return req(loc, tries);
    }
    if (code >= 500 && tries > 1) { sleep(3000, 6000); return req(url, tries - 1); }
    last = url; return res;
  }
  return { get: url => req(url, 3) };
}

// ══════════════ 채널별 ══════════════
// 지그재그: 브랜드 베스트 페이지 1회 호출 → '630g' 상품명 + price_without_decimal
let zigzagCache_ = null;
function fetchZigzag_(nameKey) {
  if (!zigzagCache_) {
    const html = getHtml_('https://zigzag.kr/cq-7r10rbhw/best');
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    const json = m ? m[1] : html;
    zigzagCache_ = [];
    const re = /"name"\s*:\s*"([^"]*630g[^"]*)"/g;
    let x;
    while ((x = re.exec(json)) !== null) {
      const pm = json.substring(x.index, x.index + 500).match(/"price_without_decimal"\s*:\s*(\d+)/);
      if (pm) zigzagCache_.push({ name: x[1], price: parseInt(pm[1], 10) });
    }
    Logger.log(`  지그재그 630g 상품 ${zigzagCache_.length}개 수집`);
  }
  const hit = zigzagCache_.filter(i => i.name.indexOf(nameKey) >= 0)[0];
  if (!hit) throw new Error(`지그재그 베스트에서 "${nameKey}" 상품 없음`);
  return hit.price;
}

// 에이블리: 익명 토큰 → /api/v3/goods/{id}/basic/ 의 base_thumbnail_price (쿠폰 미적용 즉시할인가)
let ablyToken_ = null;
function ablyHeaders_() {
  const h = { 'User-Agent': UA_M, 'Accept': 'application/json', 'Origin': 'https://m.a-bly.com', 'Referer': 'https://m.a-bly.com/' };
  if (ablyToken_) h['X-Anonymous-Token'] = ablyToken_;
  return h;
}
function ablyGetToken_() {
  for (const method of ['get', 'post']) {
    const r = UrlFetchApp.fetch('https://api.a-bly.com/api/v2/anonymous/token/', { method, headers: ablyHeaders_(), muteHttpExceptions: true });
    if (r.getResponseCode() < 400) {
      try { const j = JSON.parse(r.getContentText()); if (j.token) return j.token; } catch (e) {}
    }
  }
  throw new Error('에이블리 익명 토큰 발급 실패');
}
function fetchAbly_(url) {
  const id = url.match(/goods\/(\d+)/)[1];
  if (!ablyToken_) ablyToken_ = ablyGetToken_();
  const r = UrlFetchApp.fetch(`https://api.a-bly.com/api/v3/goods/${id}/basic/`, { headers: ablyHeaders_(), muteHttpExceptions: true });
  if (r.getResponseCode() >= 400) throw new Error(`에이블리 API HTTP ${r.getResponseCode()}`);
  let price = null;
  (function rec(x) { // 중첩 구조 어디에 있든 첫 base_thumbnail_price
    if (price || !x || typeof x !== 'object') return;
    if (x.base_thumbnail_price != null) { price = parseInt(String(x.base_thumbnail_price).replace(/\D/g, ''), 10); return; }
    Object.keys(x).forEach(k => rec(x[k]));
  })(JSON.parse(r.getContentText()));
  return price >= MIN_VALID_PRICE && price <= MAX_VALID_PRICE ? price : null; // 이상값 기입 방지
}

// 11번가: 셀러 오픈API (웹은 Cloudflare가 Google IP 차단). selPrc = 판매가(쿠폰 미적용)
function fetch11st_(url) {
  const key = PropertiesService.getScriptProperties().getProperty('ST11_KEY');
  if (!key) throw new Error('스크립트 속성 ST11_KEY 없음 (11번가 오픈API 키)');
  const no = url.match(/products\/(\d+)/)[1];
  const body = '<?xml version="1.0" encoding="utf-8"?><SearchProduct><prdNo>' + no + '</prdNo><limit>10</limit></SearchProduct>';
  const r = UrlFetchApp.fetch('https://api.11st.co.kr/rest/prodmarketservice/prodmarket', {
    method: 'post', contentType: 'text/xml; charset=utf-8', payload: body, headers: { openapikey: key }, muteHttpExceptions: true,
  });
  const x = r.getContentText('euc-kr');
  if (r.getResponseCode() >= 400) throw new Error(`11번가 API HTTP ${r.getResponseCode()} ${x.slice(0, 150)}`);
  const sel = x.match(/<selPrc>(\d+)<\/selPrc>/), cp = x.match(/<cuponcheck>(\w)<\/cuponcheck>/);
  Logger.log(`  11번가 selPrc=${sel && sel[1]} cuponcheck=${cp && cp[1]} (Y면 즉시할인쿠폰 별도 적용)`);
  if (!sel) throw new Error('11번가 응답에 selPrc 없음: ' + x.slice(0, 200));
  return parseInt(sel[1], 10);
}
