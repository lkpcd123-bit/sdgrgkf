"""
외부채널 데일리 가격 수집기 (지그재그 / 에이블리 / 11번가) — Python 버전
시트: '외부채널_데일리 가격 시트' / B열=날짜 / 2행=채널 / 3행=라벨(1통, 1+1, 4통)

준비
  pip install requests gspread
  1) 구글 클라우드에서 서비스 계정 JSON 키 발급 → 이 파일 옆에 service_account.json 으로 저장
  2) 구글 시트 공유에 서비스 계정 이메일(client_email)을 '편집자'로 추가
  3) 환경변수 ST11_KEY = 11번가 오픈API 키 (코드에 직접 넣지 말 것)
실행
  python price_collector.py          # 수집 + 시트 기입
  python price_collector.py --test   # 수집만 (시트 안 건드림)
"""
import json, os, re, sys, time
from datetime import date

import gspread
import requests

SHEET_ID = '1YIVRLmiS1LMQnBEp8-eLq3_v21lsOUsTkLcwTjInqTk'
SHEET_NAME = '외부채널_데일리 가격 시트'
KEY_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'service_account.json')
DATE_COL, CHANNEL_ROW, LABEL_ROW = 2, 2, 3  # 1-based
MIN_PRICE, MAX_PRICE = 10000, 999999

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
UA_M = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'

PRODUCTS = [
    {'channel': '지그재그', 'label': '1통', 'name_key': 'x 1통'},
    {'channel': '지그재그', 'label': '1+1', 'name_key': 'x 2통'},
    {'channel': '지그재그', 'label': '4통', 'name_key': 'x 4통'},
    {'channel': '에이블리', 'label': '1통', 'url': 'https://m.a-bly.com/goods/14629068'},
    {'channel': '에이블리', 'label': '1+1', 'url': 'https://m.a-bly.com/goods/60149687'},
    {'channel': '에이블리', 'label': '4통', 'url': 'https://m.a-bly.com/goods/63688783'},
    {'channel': '11번가', 'label': '1통', 'url': 'https://www.11st.co.kr/products/9075133681'},
    {'channel': '11번가', 'label': '1+1', 'url': 'https://www.11st.co.kr/products/2833159828'},
    {'channel': '11번가', 'label': '4통', 'url': 'https://www.11st.co.kr/products/9169644418'},
]

http = requests.Session()  # 쿠키 유지 (Human 세션 역할)
http.headers.update({'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9'})


def valid(n):
    return n if n is not None and MIN_PRICE <= n <= MAX_PRICE else None


# ══════════════ 채널별 ══════════════
_zigzag = None


def fetch_zigzag(name_key):
    """브랜드 베스트 페이지 1회 호출 → '630g' 상품명 + price_without_decimal"""
    global _zigzag
    if _zigzag is None:
        r = http.get('https://zigzag.kr/cq-7r10rbhw/best', timeout=30)
        r.raise_for_status()
        m = re.search(r'<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', r.text)
        blob = m.group(1) if m else r.text
        _zigzag = []
        for x in re.finditer(r'"name"\s*:\s*"([^"]*630g[^"]*)"', blob):
            pm = re.search(r'"price_without_decimal"\s*:\s*(\d+)', blob[x.start():x.start() + 500])
            if pm:
                _zigzag.append((x.group(1), int(pm.group(1))))
        print(f'  지그재그 630g 상품 {len(_zigzag)}개 수집')
    for name, price in _zigzag:
        if name_key in name:
            return price
    raise RuntimeError(f'지그재그 베스트에서 "{name_key}" 상품 없음')


_ably_token = None


def _ably_headers():
    h = {'User-Agent': UA_M, 'Accept': 'application/json',
         'Origin': 'https://m.a-bly.com', 'Referer': 'https://m.a-bly.com/'}
    if _ably_token:
        h['X-Anonymous-Token'] = _ably_token
    return h


def fetch_ably(url):
    """익명 토큰 → /goods/{id}/basic/ 의 base_thumbnail_price (쿠폰 미적용 즉시할인가)"""
    global _ably_token
    gid = re.search(r'goods/(\d+)', url).group(1)
    if not _ably_token:
        for method in ('GET', 'POST'):
            r = http.request(method, 'https://api.a-bly.com/api/v2/anonymous/token/',
                             headers=_ably_headers(), timeout=30)
            if r.ok and r.json().get('token'):
                _ably_token = r.json()['token']
                break
        else:
            raise RuntimeError('에이블리 익명 토큰 발급 실패')
    r = http.get(f'https://api.a-bly.com/api/v3/goods/{gid}/basic/', headers=_ably_headers(), timeout=30)
    r.raise_for_status()

    def find(x):  # 중첩 구조 어디에 있든 첫 base_thumbnail_price
        if isinstance(x, dict):
            if x.get('base_thumbnail_price') is not None:
                return x['base_thumbnail_price']
            x = list(x.values())
        if isinstance(x, list):
            for v in x:
                got = find(v)
                if got is not None:
                    return got
        return None

    v = find(r.json())
    return valid(int(re.sub(r'\D', '', str(v))) if v is not None else None)


def fetch_11st(url):
    """셀러 오픈API. selPrc = 판매가(쿠폰 미적용), cuponcheck=Y면 즉시할인쿠폰 별도 적용"""
    key = os.environ.get('ST11_KEY')
    if not key:
        raise RuntimeError('환경변수 ST11_KEY 없음 (11번가 오픈API 키)')
    no = re.search(r'products/(\d+)', url).group(1)
    body = f'<?xml version="1.0" encoding="utf-8"?><SearchProduct><prdNo>{no}</prdNo><limit>10</limit></SearchProduct>'
    r = requests.post('https://api.11st.co.kr/rest/prodmarketservice/prodmarket',
                      data=body.encode('utf-8'), timeout=30,
                      headers={'Content-Type': 'text/xml; charset=utf-8', 'openapikey': key})
    x = r.content.decode('euc-kr', errors='replace')
    if r.status_code >= 400:
        raise RuntimeError(f'11번가 API HTTP {r.status_code} {x[:150]}')
    sel = re.search(r'<selPrc>(\d+)</selPrc>', x)
    cp = re.search(r'<cuponcheck>(\w)</cuponcheck>', x)
    print(f'  11번가 selPrc={sel and sel.group(1)} cuponcheck={cp and cp.group(1)} (Y면 즉시할인쿠폰 별도 적용)')
    if not sel:
        raise RuntimeError('11번가 응답에 selPrc 없음: ' + x[:200])
    return int(sel.group(1))


def fetch_price(p):
    if p['channel'] == '지그재그':
        return fetch_zigzag(p['name_key'])
    if p['channel'] == '에이블리':
        return fetch_ably(p['url'])
    return fetch_11st(p['url'])


# ══════════════ 시트 유틸 ══════════════
def norm(s):
    return re.sub(r'[\s\[\]]', '', str(s or ''))


def find_column(rows, channel, label):
    """2행 채널(병합셀은 앞 값 이어받기) + 3행 라벨로 열 번호(1-based) 찾기"""
    ch = ''
    width = max(len(rows[CHANNEL_ROW - 1]), len(rows[LABEL_ROW - 1]))
    for i in range(width):
        c = rows[CHANNEL_ROW - 1][i].strip() if i < len(rows[CHANNEL_ROW - 1]) else ''
        l = rows[LABEL_ROW - 1][i] if i < len(rows[LABEL_ROW - 1]) else ''
        ch = c or ch
        if ch == channel and norm(l) == norm(label):
            return i + 1
    raise RuntimeError(f"열을 찾지 못함: 채널='{channel}', 라벨='{label}'")


def find_date_row(sh, rows, today):
    """오늘 날짜 행 번호(1-based). 없으면 마지막 날짜 행 아래에 새로 만든다."""
    want = [today.year, today.month, today.day]
    last = LABEL_ROW
    for i in range(LABEL_ROW, len(rows)):
        c = rows[i][DATE_COL - 1] if len(rows[i]) >= DATE_COL else ''
        if not c.strip():
            continue
        last = i + 1
        if [int(n) for n in re.findall(r'\d+', c)[:3]] == want:
            return i + 1
    row = last + 1
    sh.update_cell(row, DATE_COL, today.strftime('%Y-%m-%d'))
    print(f'오늘 날짜 행 생성: B{row}')
    return row


# ══════════════ 메인 ══════════════
def main(test=False):
    sh = None
    if not test:
        sh = gspread.service_account(filename=KEY_FILE).open_by_key(SHEET_ID).worksheet(SHEET_NAME)
        rows = sh.get_all_values()
        row = find_date_row(sh, rows, date.today())
    for i, p in enumerate(PRODUCTS):
        tag = f"[{p['channel']}-{p['label']}]"
        try:
            if i and p.get('url'):
                time.sleep(1.5)
            price = fetch_price(p)
            if not price:
                print(f'❌ {tag} 가격 추출 실패')
                continue
            if test:
                print(f'{tag} {price}원')
                continue
            col = find_column(rows, p['channel'], p['label'])
            sh.update_cell(row, col, price)
            print(f'✅ {tag} {price}원 → {gspread.utils.rowcol_to_a1(row, col)}')
        except Exception as e:
            print(f'❌ {tag} {e}')


if __name__ == '__main__':
    main(test='--test' in sys.argv)
