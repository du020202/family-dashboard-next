"""auto_sync.py 에서 불러 쓰는 Supabase 전송 모듈 (표준 라이브러리만 사용).

    from supa_ingest import write, read, upload

토큰은 코드에 적지 않고 환경변수 FAM_INGEST_TOKEN 에서 읽는다.
실패하면 IngestError 를 던지므로 기존 GitHub 저장 단계와 따로 try 로 감싼다.
"""
import json
import os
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
