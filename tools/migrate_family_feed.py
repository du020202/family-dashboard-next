"""기존 가족 대시보드의 data.enc.json, media.enc.json 을 풀어 Supabase family_feed 로 한 번 옮긴다.

    pip install cryptography          (이미 있으면 생략)
    python migrate_family_feed.py --dry-run     풀리는지만 확인하고 보내지 않는다
    python migrate_family_feed.py               실제로 보낸다

- 원본 파일은 읽기만 한다. 기본은 기존 사이트 주소에서 받고, --from 으로 PC 의 폴더를 줄 수 있다.
- PIN 은 실행할 때 물어보며 화면이나 파일에 남기지 않는다. 엄마, 아빠, 아이 PIN 중 아무거나 된다.
- 여러 번 실행해도 되지만, 피클이 push_family 를 시작한 뒤에는 옛 내용으로 되돌리게 되니 실행하지 않는다.
"""
import argparse
import base64
import getpass
import json
import os
import sys
import urllib.request

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from supa_ingest import FAMILY_SECTIONS, IngestError, push_family

SITE = "https://du020202.github.io/family-dashboard/"
b64 = base64.b64decode


def load(src, name):
    if src.startswith(("http://", "https://")):
        with urllib.request.urlopen(src.rstrip("/") + "/" + name, timeout=60) as r:
            return json.load(r)
    with open(os.path.join(src, name), encoding="utf-8") as f:
        return json.load(f)


def opened(env, key):
    return json.loads(AESGCM(key).decrypt(b64(env["iv"]), b64(env["ct"]), None))


def master_key(keys, pin):
    for slot in keys["slots"]:
        kdf = PBKDF2HMAC(SHA256(), 32, b64(slot["salt"]), 100000)
        try:
            return b64(opened(slot, kdf.derive(pin.encode()))["mk"])
        except InvalidTag:
            continue
    sys.exit("PIN 이 맞지 않습니다")


def main():
    ap = argparse.ArgumentParser(description="data.enc.json -> family_feed 초기 이관")
    ap.add_argument("--from", dest="src", default=SITE, help="암호화 파일이 있는 폴더나 주소 (기본: 기존 사이트)")
    ap.add_argument("--dry-run", action="store_true", help="보내지 않고 내용 요약만 보여 준다")
    a = ap.parse_args()

    key = master_key(load(a.src, "key.enc.json"), getpass.getpass("기존 대시보드 PIN: ").strip())
    data = opened(load(a.src, "data.enc.json"), key)
    media = opened(load(a.src, "media.enc.json"), key)

    print("기준 시각:", data.get("asOf"))
    for k, v in data.items():
        n = f"{len(v)}개" if isinstance(v, (list, dict)) else "값"
        print(f"  {k:16} {n}" + ("" if k in FAMILY_SECTIONS else "   (화면에서 쓰지 않는 섹션, 그대로 보냄)"))
    print("원본 사진:", {k: len(v) for k, v in media.items() if isinstance(v, list)})
    if a.dry_run:
        print("확인만 했습니다. 보내려면 --dry-run 없이 실행하세요.")
        return
    try:
        print("보냈습니다:", push_family(data, media))
    except IngestError as e:
        sys.exit(f"보내지 못했습니다: {e}")


if __name__ == "__main__":
    main()
