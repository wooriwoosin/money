-- ============================================================
-- 네이버웍스 로그인 연동용 DB 함수
-- Supabase SQL Editor에 전체 복붙 후 Run
-- (users_admin.sql 을 먼저 실행한 뒤에 실행하세요)
-- ============================================================

-- 1) OAuth state 저장 테이블 (위조/재사용 방지)
create table if not exists naver_oauth_states (
  state_hash  text primary key,
  return_path text,
  created_at  timestamptz not null default now()
);
alter table naver_oauth_states enable row level security;  -- 직접 접근 차단(함수만)

-- 2) 핸드오프 코드 테이블 (세션 토큰을 URL에 노출하지 않기 위한 1회용 교환 코드)
create table if not exists naver_handoff (
  code       text primary key,
  token      text not null,
  created_at timestamptz not null default now()
);
alter table naver_handoff enable row level security;  -- 직접 접근 차단(함수만)

-- 3) 로그인 시작: state 저장 (Edge Function=service_role 전용)
create or replace function naver_state_begin(p_state text, p_return text)
returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  delete from naver_oauth_states where created_at < now() - interval '15 minutes';
  insert into naver_oauth_states(state_hash, return_path)
  values (encode(digest(p_state, 'sha256'), 'hex'), nullif(p_return, ''));
end $$;

-- 4) 콜백: state 검증 + 1회 소비 (service_role 전용)
create or replace function naver_state_consume(p_state text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_row naver_oauth_states;
begin
  delete from naver_oauth_states where created_at < now() - interval '15 minutes';
  select * into v_row from naver_oauth_states
    where state_hash = encode(digest(p_state, 'sha256'), 'hex');
  if v_row.state_hash is null then return json_build_object('ok', false); end if;
  delete from naver_oauth_states where state_hash = v_row.state_hash;  -- 재사용 금지
  return json_build_object('ok', true, 'return_path', v_row.return_path);
end $$;

-- 5) 이메일 → 세션 발급 + 핸드오프 코드 반환 (service_role 전용)
--    naver_email 이 등록되고 active 인 직원만 통과 (인증 ≠ 권한, 권한은 role 그대로)
create or replace function naver_session_from_email(p_email text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_user app_users; v_token text; v_code text;
begin
  select * into v_user from app_users
    where lower(naver_email) = lower(trim(p_email)) and coalesce(active, true) = true;
  if v_user.id is null then
    return json_build_object('ok', false, 'error', 'not_registered');
  end if;
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into app_sessions(token, username, expires_at)
    values (v_token, v_user.username, now() + interval '8 hours');
  delete from app_sessions where expires_at < now();
  v_code := encode(gen_random_bytes(18), 'hex');
  delete from naver_handoff where created_at < now() - interval '2 minutes';
  insert into naver_handoff(code, token) values (v_code, v_token);
  return json_build_object('ok', true, 'handoff', v_code);
end $$;

-- 6) 프론트: 핸드오프 코드 → 실제 세션 교환 (1회용, anon 허용)
create or replace function naver_claim(p_handoff text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_row naver_handoff; v_user app_users;
begin
  delete from naver_handoff where created_at < now() - interval '2 minutes';
  select * into v_row from naver_handoff where code = p_handoff;
  if v_row.code is null then return json_build_object('ok', false); end if;
  delete from naver_handoff where code = v_row.code;  -- 1회 사용 후 폐기
  select u.* into v_user from app_sessions s join app_users u on u.username = s.username
    where s.token = v_row.token and s.expires_at > now();
  if v_user.id is null then return json_build_object('ok', false); end if;
  return json_build_object('ok', true, 'token', v_row.token, 'username', v_user.username,
                           'role', v_user.role, 'name', v_user.name);
end $$;

-- 7) 실행 권한
--    프론트(anon)는 naver_claim 만. 나머지는 Edge Function(service_role)만.
revoke all on function naver_state_begin(text, text)   from anon, authenticated;
revoke all on function naver_state_consume(text)        from anon, authenticated;
revoke all on function naver_session_from_email(text)   from anon, authenticated;
grant execute on function naver_claim(text)             to anon;
grant execute on function naver_state_begin(text, text) to service_role;
grant execute on function naver_state_consume(text)      to service_role;
grant execute on function naver_session_from_email(text) to service_role;
