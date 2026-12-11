-- ============================================================
-- 사용자 관리 + 네이버웍스 연동 준비
-- Supabase SQL Editor에 전체 복붙 후 Run
-- ============================================================

-- 1) app_users 확장: 네이버웍스 이메일, 활성 여부
alter table app_users add column if not exists naver_email text;
alter table app_users add column if not exists active boolean default true;
create unique index if not exists idx_app_users_naver
  on app_users (lower(naver_email)) where naver_email is not null;

-- 2) 세션 토큰 → 역할 (내부 헬퍼)
create or replace function app_role(p_token text)
returns text language sql security definer set search_path = public, extensions as $$
  select u.role from app_sessions s join app_users u on u.username = s.username
  where s.token = p_token and s.expires_at > now();
$$;

-- 3) 로그인: 역할 반환 + 비활성 계정 차단 (기존 app_login 교체)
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
  insert into app_sessions(token, username, expires_at) values (v_token, v_user.username, now() + interval '8 hours');
  delete from app_sessions where expires_at < now();
  return json_build_object('ok', true, 'token', v_token, 'username', v_user.username, 'role', v_user.role, 'name', v_user.name);
end $$;

-- 4) 세션 복원용: 토큰 → 내 정보(역할 포함)
create or replace function app_me(p_token text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_user app_users;
begin
  select u.* into v_user from app_sessions s join app_users u on u.username = s.username
  where s.token = p_token and s.expires_at > now();
  if v_user.id is null then return json_build_object('ok', false); end if;
  return json_build_object('ok', true, 'username', v_user.username, 'role', v_user.role, 'name', v_user.name);
end $$;

-- 5) 관리자 가드 (내부 헬퍼)
create or replace function app_require_admin(p_token text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare v_role text;
begin
  v_role := app_role(p_token);
  if v_role is null then raise exception '세션이 만료됐습니다.'; end if;
  if v_role <> 'admin' then raise exception '관리자 권한이 필요합니다.'; end if;
  return v_role;
end $$;

-- 6) 사용자 목록
create or replace function app_list_users(p_token text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_rows json;
begin
  perform app_require_admin(p_token);
  select coalesce(json_agg(t order by t.username), '[]'::json) into v_rows from (
    select username, name, role, naver_email, coalesce(active, true) as active,
           to_char(created_at, 'YYYY-MM-DD') as created_at
    from app_users
  ) t;
  return json_build_object('ok', true, 'users', v_rows);
end $$;

-- 7) 사용자 추가
create or replace function app_create_user(p_token text, p_username text, p_password text, p_role text, p_name text, p_naver_email text)
returns json language plpgsql security definer set search_path = public, extensions as $$
begin
  perform app_require_admin(p_token);
  if coalesce(trim(p_username), '') = '' then return json_build_object('ok', false, 'error', '아이디를 입력하세요.'); end if;
  if exists(select 1 from app_users where username = p_username) then
    return json_build_object('ok', false, 'error', '이미 존재하는 아이디입니다.');
  end if;
  insert into app_users(username, password_hash, role, name, naver_email, active)
  values (p_username,
          crypt(coalesce(nullif(p_password, ''), encode(gen_random_bytes(12), 'hex')), gen_salt('bf')),
          coalesce(nullif(p_role, ''), 'user'),
          nullif(trim(p_name), ''),
          nullif(trim(p_naver_email), ''),
          true);
  return json_build_object('ok', true);
end $$;

-- 8) 사용자 수정 (비번 제외)
create or replace function app_update_user(p_token text, p_username text, p_role text, p_name text, p_naver_email text, p_active boolean)
returns json language plpgsql security definer set search_path = public, extensions as $$
begin
  perform app_require_admin(p_token);
  update app_users set
    role        = coalesce(nullif(p_role, ''), role),
    name        = nullif(trim(p_name), ''),
    naver_email = nullif(trim(p_naver_email), ''),
    active      = coalesce(p_active, active)
  where username = p_username;
  if not found then return json_build_object('ok', false, 'error', '사용자를 찾을 수 없습니다.'); end if;
  return json_build_object('ok', true);
end $$;

-- 9) 비밀번호 재설정
create or replace function app_reset_password(p_token text, p_username text, p_new_password text)
returns json language plpgsql security definer set search_path = public, extensions as $$
begin
  perform app_require_admin(p_token);
  if coalesce(p_new_password, '') = '' then return json_build_object('ok', false, 'error', '새 비밀번호를 입력하세요.'); end if;
  update app_users set password_hash = crypt(p_new_password, gen_salt('bf')) where username = p_username;
  if not found then return json_build_object('ok', false, 'error', '사용자를 찾을 수 없습니다.'); end if;
  return json_build_object('ok', true);
end $$;

-- 10) 사용자 삭제 (본인/마지막 관리자 보호)
create or replace function app_delete_user(p_token text, p_username text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare v_me text;
begin
  perform app_require_admin(p_token);
  select username into v_me from app_sessions where token = p_token;
  if p_username = v_me then return json_build_object('ok', false, 'error', '본인 계정은 삭제할 수 없습니다.'); end if;
  if (select role from app_users where username = p_username) = 'admin'
     and (select count(*) from app_users where role = 'admin') <= 1 then
    return json_build_object('ok', false, 'error', '마지막 관리자는 삭제할 수 없습니다.');
  end if;
  delete from app_users where username = p_username;
  if not found then return json_build_object('ok', false, 'error', '사용자를 찾을 수 없습니다.'); end if;
  return json_build_object('ok', true);
end $$;

-- 11) anon 실행 권한 (프론트가 직접 부르는 함수만)
grant execute on function app_me(text)                                        to anon;
grant execute on function app_list_users(text)                                to anon;
grant execute on function app_create_user(text, text, text, text, text, text) to anon;
grant execute on function app_update_user(text, text, text, text, text, boolean) to anon;
grant execute on function app_reset_password(text, text, text)                to anon;
grant execute on function app_delete_user(text, text)                         to anon;
