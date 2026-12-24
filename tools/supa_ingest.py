"""auto_sync.py 에서 불러 쓰는 Supabase 전송 모듈 (표준 라이브러리만 사용).

    from supa_ingest import push_family, push_library, write, read, upload

토큰은 코드에 적지 않고 환경변수 FAM_INGEST_TOKEN 에서 읽는다.
실패하면 IngestError 를 던지므로 기존 GitHub 저장 단계와 따로 try 로 감싼다.
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

ENDPOINT = os.environ.get(
    "FAM_INGEST_URL", "https://ozswoplshqxqvgkvwwqq.supabase.co/functions/v1/ingest")
CHUNK = 500


class IngestError(RuntimeError):
    pass


def _send(req, tries=4):
    """네트워크 오류와 5xx, 429 만 다시 시도한다. 모든 요청은 두 번 보내도 결과가 같다."""
    for n in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            msg = e.read().decode("utf-8", "replace")
            if (e.code < 500 and e.code != 429) or n == tries - 1:
                raise IngestError(f"HTTP {e.code}: {msg}") from None
        except OSError as e:
            if n == tries - 1:
                raise IngestError(f"연결 실패: {e}") from None
        time.sleep(2 ** n)


def _call(body):
    token = os.environ.get("FAM_INGEST_TOKEN", "")
    if not token:
        raise IngestError("환경변수 FAM_INGEST_TOKEN 이 없습니다")
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    return json.loads(_send(urllib.request.Request(ENDPOINT, data=data, method="POST", headers={
        "content-type": "application/json", "x-ingest-token": token})))


def write(table, rows, replace=False):
    """rows: 열 이름이 모두 같은 dict 목록.
    replace=True 는 '지금 상태 전체'를 보낼 때만 쓴다. 보낸 목록에 없는 행은 지워진다.
    빈 목록은 서버가 거절한다 (수집 실패로 테이블이 비는 것을 막기 위함)."""
    rows = list(rows)
    if replace:   # 나눠 보내면 앞 묶음이 지워지므로 한 번에 보낸다
        return _call({"action": "write", "table": table, "rows": rows, "mode": "replace"})
    total = {"table": table, "written": 0, "deleted": 0}
    for i in range(0, len(rows), CHUNK):
        total["written"] += _call({"action": "write", "table": table, "rows": rows[i:i + CHUNK]})["written"]
    return total


def read(table):
    """화면에서 사용자가 입력한 내용(제외 시리즈, 취소 요청 등)을 받아온다."""
    out, offset = [], 0
    while offset is not None:
        res = _call({"action": "read", "table": table, "offset": offset})
        out += res["rows"]
        offset = res["next"]
    return out


def upload(path, data, content_type="application/octet-stream"):
    """kakao-media 버킷에 bytes 를 올린다. path 예: f/00719f070ac7d476.webp"""
    url = _call({"action": "upload_url", "path": path})["url"]
    _send(urllib.request.Request(url, data=data, method="PUT", headers={
        "content-type": content_type, "x-upsert": "true"}))


# ---------- 도서관: data.enc.json 으로 암호화하기 직전의 DATA(dict) 를 그대로 넘긴다 ----------
_LIB = {   # DATA 의 키 -> (테이블, {열: DATA 안의 이름}, 값이 없을 때 넣을 기본값)
    "loans": ("lib_loans", {c: c for c in "t who lib loan due ext hold tags note".split()}, {"hold": False, "tags": []}),
    "reserves": ("lib_reserves", {c: c for c in "t who lib rank queue ret arrived until tags note since".split()}, {"tags": []}),
    "holds": ("lib_holds", {**{c: c for c in "t who lib status since until tags note".split()},
                            "from_lib": "from", "to_lib": "to"}, {"tags": []}),
    "logs": ("lib_logs", {c: c for c in "at tm kind t lib who st tags body".split()}, {"tags": []}),
    "series": ("lib_series", {**{c: c for c in "name status max n vols gaps last loans".split()},
                              "gap_note": "gapNote"}, {"vols": [], "gaps": []}),
}


def _value(v, default):
    return default if v is None or v == "" else v


def _book_key(b):
    return b.get("key") or "t:" + re.sub(r"[^0-9a-z가-힣]", "", b.get("t") or "", flags=re.I).lower()


def push_library(data):
    """도서관 데이터 전체를 맞춘다. 제외, 읽음, 취소 요청 같은 사용자 입력은 건드리지 않는다.
    빈 목록은 보내지 않으므로, 목록이 정말로 0건이 되면 이전 행이 남는다. 결과의 skipped 로 알 수 있다."""
    done, skipped = {}, []

    def send(table, rows):
        if rows:
            done[table] = write(table, rows, replace=True)["written"]
        else:
            skipped.append(table)

    for key, (table, cols, defaults) in _LIB.items():
        rows = []
        for x in data.get(key) or []:
            row = {c: _value(x.get(src), defaults.get(c)) for c, src in cols.items()}
            if key == "series":
                row["extra"] = {k: v for k, v in x.items() if k not in cols.values()}
            rows.append(row)
        send(table, rows)
    send("lib_books", [{"list": name, "book_key": _book_key(b), "t": b["t"], "payload": b}
                       for name in ("recs", "newbooks") for b in data.get(name) or []])
    # 기준 시각(asOf)이 들어 있는 feed 를 마지막에 보내, 앞에서 실패하면 화면의 시각도 바뀌지 않게 한다
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    feed = [{"section": k, "payload": v, "updated_at": now} for k, v in data.items()
            if k not in _LIB and k not in ("recs", "newbooks") and v is not None]
    if feed:
        done["lib_feed"] = write("lib_feed", feed)["written"]
    return {"written": done, "skipped": skipped}


# ---------- 가족 대시보드: data.enc.json 으로 암호화하기 직전의 DATA(dict) 를 그대로 넘긴다 ----------
# family_feed(section 기본키, payload, updated_at). DATA 의 최상위 키 하나가 섹션 하나가 된다.
FAMILY_SECTIONS = {   # 화면이 읽는 섹션 -> 값이 None 일 때 대신 넣을 빈 값
    "asOf": "", "mealNote": "",
    "family": [], "weekly": [], "once": [], "ddays": [], "schoolPlans": [], "schoolVacations": [],
    "achievement": {}, "climbing": {}, "jadamMeals": {}, "library": {}, "meals": {}, "school": {},
    "schoolPlan": {}, "shortSchoolDays": {}, "skipWeekly": {}, "weather": {}, "weblis": {},
}
FAMILY_MEDIA = ("pdf", "meal", "weblis")   # 원본 사진: 각각 [{"label": 설명, "src": "data:image/..."}]


def push_family(data=None, media=None):
    """가족 대시보드의 생성 데이터를 보낸다. 할 일, 일정, 메시지 같은 사용자 입력은 다른 테이블이라 건드리지 않는다.
    data:  DATA 전체. None 값은 빈 값으로 보내 화면의 옛 내용을 지운다. 키가 아예 없는 섹션은
           이전 내용이 남고 결과의 missing 에 나온다.
    media: media.enc.json 으로 암호화하기 직전의 dict. 바뀌었을 때만 넘기면 된다."""
    if data is None and media is None:
        raise IngestError("보낼 데이터가 없습니다")
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    out = {}
    if media is not None:
        rows = [{"section": "media." + k, "payload": media.get(k) or [], "updated_at": now} for k in FAMILY_MEDIA]
        out["media"] = write("family_feed", rows)["written"]
    if data is not None:
        if not data.get("family"):
            raise IngestError("DATA 의 family(구성원 목록)가 비어 있습니다. 변수를 맞게 넘겼는지 확인하세요")
        rows = [{"section": k, "payload": FAMILY_SECTIONS.get(k, {}) if v is None else v, "updated_at": now}
                for k, v in data.items()]
        out["written"] = write("family_feed", rows)["written"]   # 요청 하나라서 전부 들어가거나 하나도 안 들어간다
        out["missing"] = [k for k in FAMILY_SECTIONS if k not in data]
    return out
