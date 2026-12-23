# family-dashboard-next

가족 대시보드의 Supabase 전환 PoC 화면.

- 생성 데이터(날씨, 시간표, 급식 등)는 기존 `family-dashboard` 사이트의 암호화 파일을 PIN 으로 그대로 읽는다.
- 사용자 입력(할 일, 루틴, 메시지, 일정, 성취 기록, 상태)은 Supabase 에 가족 계정 로그인으로 저장한다.
- 이 저장소에는 공개 키(`config.js`)만 있다. secret 키, PIN, 데이터 파일은 없다.

| 파일 | 역할 |
|---|---|
| `index.html` | 기존 화면 사본. 저장 부분만 Supabase 어댑터 호출로 바꿈 |
| `supa-sync.js` | 로그인, 행 단위 저장/받기 어댑터 |
| `config.js` | Supabase 주소와 공개 키 |
| `vendor/supabase.js` | supabase-js 2.121.0 브라우저 번들 |
