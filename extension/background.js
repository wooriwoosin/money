// 백그라운드: workline '엑셀 내보내기(export)'를 대신 실행 → xlsx 받아 파싱 → 앱에 전달
// 상세조회(unmask)/목록조회를 안 해서 봇 제한을 아예 안 거치고, 수동 엑셀과 동일한 데이터.
importScripts('xlsx.full.min.js');

const WL = 'https://workline.kr';
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function getJSON(u) { return fetch(u, { credentials: 'include', headers: { 'Accept': 'application/json' } }).then(r => r.json()); }
function pad(n) { return String(n).padStart(2, '0'); }
function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

// 엑셀 바이너리 → 행 배열 (앱의 parseNormalXls와 동일: type array, defval '', raw false, 헤더 trim)
function parseXlsxBuf(buf) {
  const wb = XLSX.read(buf, { type: 'array', cellDates: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false });
  return raw.map(row => { const o = {}; Object.keys(row).forEach(k => { o[String(k).trim()] = row[k]; }); return o; });
}

const LABEL = { jajeom: '자점', hyeomnyeok: '협력', gaetong: '개통', gaetongCheck_today: '개통확인(오늘)', gaetongCheck_sunday: '개통확인(일요일)' };

// workline이 준 답변에서 사람이 읽을 이유만 뽑기
function reasonOf(c) {
  if (!c) return '응답 없음';
  const e = c.error || c.message || c.msg || (c.job && c.job.error);
  const t = (e && typeof e === 'object') ? (e.message || JSON.stringify(e)) : e;
  return String(t || JSON.stringify(c)).slice(0, 200);
}

// 내보내기가 안 만들어졌을 때: 목록 건수를 조회해서 '정말 0건'인지 확인 (확인 안 되면 null)
async function countOrders(def) {
  try {
    const j = await getJSON(WL + '/api/orders?size=1&page=1&' + def.q);
    const d = j && j.success !== false && j.data;
    const total = d && d.pagination && d.pagination.total;
    if (total == null || !Array.isArray(d.items)) return null;
    return Math.max(Number(total), d.items.length);
  } catch (e) { return null; }
}

// 한 필터에 대해: 내보내기 생성 → 완료 대기 → 다운로드 → 파싱
async function exportFilter(def, onProg) {
  const name = LABEL[def.key] || def.key;
  onProg(name + ' 조회 중...');
  let c;
  try { c = await getJSON(WL + '/api/orders/export?size=10000&history=1&' + def.q); }
  catch (e) { c = { error: 'workline 응답을 읽지 못함 (' + e.message + ')' }; }
  const jobId = c && c.job && c.job.jobId;
  if (!jobId) {
    // 해당 날짜에 건이 없으면 workline이 엑셀을 만들지 않음 → 0건으로 처리하고 계속 진행
    const n = await countOrders(def);
    if (n === 0) { onProg(name + ' 0건'); return []; }
    throw new Error(name + ' 엑셀 생성 실패' + (n ? ' (조회된 건수 ' + n + '건)' : '') + '\nworkline 답변: ' + reasonOf(c));
  }
  let job = (c && c.job) || {};
  for (let t = 0; t < 90 && !(job.status === 'done' && job.downloadable); t++) {
    await sleep(700);
    const pj = await getJSON(WL + '/api/orders/export-jobs/' + jobId);
    job = (pj && pj.job) || {};
    if (job.error) throw new Error(name + ' 내보내기 오류: ' + reasonOf({ error: job.error }));
    onProg(name + ' 내보내기 ' + (job.percent || 0) + '%');
  }
  if (!(job.status === 'done' && job.downloadable)) throw new Error(name + ' 내보내기 시간초과');
  onProg(name + ' 파일 받는 중...');
  const resp = await fetch(WL + '/api/orders/export-jobs/' + jobId + '/download', { credentials: 'include' });
  const buf = await resp.arrayBuffer();
  const rows = parseXlsxBuf(buf);
  onProg(name + ' 완료 (' + rows.length + '건)');
  return rows;
}

async function collect(onProg, dates) {
  onProg('workline 연결 확인...');
  let me;
  try { me = await getJSON(WL + '/api/auth/me'); }
  catch (e) { throw new Error('workline에 연결하지 못했습니다. (네트워크/권한 확인)'); }
  if (!me || me.success === false || !me.data) {
    throw new Error('workline 로그인이 필요합니다. 같은 브라우저에서 workline.kr에 로그인한 뒤 다시 눌러주세요.');
  }

  // 날짜: 앱 화면의 기준일을 그대로 사용 (없으면 실제 오늘)
  // 자점=기준일, 협력=이번주 일요일, 개통=전월1일~기준일 전날
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const now = isDate(dates && dates.today) ? new Date(dates.today + 'T00:00:00') : new Date();
  const today = ymd(now);
  const sd = new Date(now); sd.setDate(now.getDate() + ((7 - now.getDay()) % 7)); const sunday = isDate(dates && dates.sunday) ? dates.sunday : ymd(sd);
  const pm = new Date(now.getFullYear(), now.getMonth() - 1, 1); const prevM1 = ymd(pm);
  const yd = new Date(now); yd.setDate(now.getDate() - 1); const yesterday = ymd(yd);
  const common = '&variant=a&spPrice=A&spGiveType=B';
  const defs = [
    { key: 'jajeom', q: 'dateField=goods5&dateFrom=' + today + '&dateTo=' + today + common },
    { key: 'hyeomnyeok', q: 'dateField=goods5&dateFrom=' + sunday + '&dateTo=' + sunday + common },
    { key: 'gaetong', q: 'dateField=goods6&dateFrom=' + prevM1 + '&dateTo=' + yesterday + common + '&courseId=14' },
    // 개통확인 필요건: 미개통 지급예정(goods3) 오늘 + 이번주 일요일 (접수완료·취소완료 등 — 화면 확인 전용, 이체 미포함)
    // 사용자가 실제 조회하는 주소와 동일하게 spPrice/spGiveType 필터는 빼고 variant 만 유지(누락 방지)
    { key: 'gaetongCheck_today',  q: 'dateField=goods3&dateFrom=' + today  + '&dateTo=' + today  + '&variant=a' },
    { key: 'gaetongCheck_sunday', q: 'dateField=goods3&dateFrom=' + sunday + '&dateTo=' + sunday + '&variant=a' }
  ];

  const out = { _meta: { today, sunday }, jajeom: [], hyeomnyeok: [], gaetong: [], gaetongCheck: [] };
  for (const def of defs) {
    const rows = await exportFilter(def, onProg);
    if (def.key === 'gaetongCheck_today' || def.key === 'gaetongCheck_sunday') out.gaetongCheck = out.gaetongCheck.concat(rows);
    else out[def.key] = rows;
  }
  return out;
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'saeumpum') return;
  port.onMessage.addListener(msg => {
    if (msg && msg.action === 'fetch') {
      collect(t => { try { port.postMessage({ type: 'progress', text: t }); } catch (e) {} }, msg)
        .then(payload => { try { port.postMessage({ type: 'done', payload }); } catch (e) {} })
        .catch(e => { try { port.postMessage({ type: 'error', error: e.message }); } catch (e) {} });
    }
  });
});
