-- ============================================================
-- 세션 만료 개선: 유지기간 연장(8시간 → 30일) + 활동 시 자동 연장(sliding)
-- Supabase SQL Editor에 전체 복붙 후 Run (번역 꺼두기)
-- ============================================================

-- 1) 세션 확인 시 자동 연장(sliding)
--    저장/검증/중복체크 등 RPC를 호출할 때마다 만료시각을 30일 뒤로 갱신.
--    → 앱을 계속 쓰는 한 세션이 끊기지 않음.
create or replace function app_check_session(p_token text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare v_user text;
begin
  update app_sessions set expires_at = now() + interval '30 days'
    where token = p_token and expires_at > now()
    returning username into v_user;
  return v_user;   -- 만료됐거나 없으면 null
end $$;

-- 2) 아이디/비번 로그인 세션 유지기간 30일 (users_admin.sql의 app_login 교체)
create or replace function app_login(p_username text, p_password text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_user app_users; v_token text;
begin
  select * into v_user from app_users where username = p_username;
  if v_user.id is null or v_user.password_hash <> crypt(p_password, v_user.password_hash) then
    return json_build_object('ok', false, 'error', '아이디 또는 비밀번호가 틀렸습니다.');
  end if;
  if v_user.active is false then
    return json_build_object('ok', false, 'error', '비활성화된 계정입니다. 관리자에게 문의하세요.');
  end if;
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into app_sessions(token, username, expires_at) values (v_token, v_user.username, now() + interval '30 days');
  delete from app_sessions where expires_at < now();
  return json_build_object('ok', true, 'token', v_token, 'username', v_user.username, 'role', v_user.role, 'name', v_user.name);
end $$;

-- 3) 세션 복원(app_me) 시에도 자동 연장 — 페이지 새로고침마다 갱신
create or replace function app_me(p_token text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_user app_users;
begin
  update app_sessions set expires_at = now() + interval '30 days'
    where token = p_token and expires_at > now();
  select u.* into v_user from app_sessions s join app_users u on u.username = s.username
    where s.token = p_token and s.expires_at > now();
  if v_user.id is null then return json_build_object('ok', false); end if;
  return json_build_object('ok', true, 'username', v_user.username, 'role', v_user.role, 'name', v_user.name);
end $$;

-- 4) 네이버웍스 로그인 세션도 30일 (naver_auth.sql의 함수 교체)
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
    values (v_token, v_user.username, now() + interval '30 days');
  delete from app_sessions where expires_at < now();
  v_code := encode(gen_random_bytes(18), 'hex');
  delete from naver_handoff where created_at < now() - interval '2 minutes';
  insert into naver_handoff(code, token) values (v_code, v_token);
  return json_build_object('ok', true, 'handoff', v_code);
end $$;
