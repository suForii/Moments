-- Switch face matching to SFace: 128 numbers per face, compared by cosine distance
-- (0 = identical, 1 = unrelated). The cutoff 0.637 is OpenCV's published one for SFace
-- (cosine similarity 0.363). Old face data cannot be compared with the new model, so
-- everyone takes their selfies again; the app asks them to.

delete from public.face_signatures;
delete from private.match_log;
alter table public.face_signatures
  alter column embedding type extensions.vector(128) using embedding::text::extensions.vector(128);

update private.settings set value = 0.637 where key in ('match_distance', 'selfie_distance');

-- Parses [[...128 numbers...], ...]; vector() rejects wrong sizes, NaN and infinity.
create or replace function private.parse_faces(p_faces jsonb, p_max int) returns setof extensions.vector
language plpgsql immutable set search_path = '' as $$
declare f jsonb; v extensions.vector;
begin
  if jsonb_typeof(p_faces) is distinct from 'array' or jsonb_array_length(p_faces) > p_max then
    raise exception 'Invalid face data.' using errcode = '22023';
  end if;
  for f in select * from jsonb_array_elements(p_faces) loop
    if jsonb_typeof(f) <> 'array' or jsonb_array_length(f) <> 128 then
      raise exception 'Invalid face data.' using errcode = '22023';
    end if;
    v := f::text::extensions.vector;
    -- An all-zero face has no direction, so cosine distance is undefined for it.
    if extensions.vector_norm(v) = 0 then
      raise exception 'Invalid face data.' using errcode = '22023';
    end if;
    return next v;
  end loop;
end $$;

create or replace function public.submit_enrollment(p_token text, p_faces jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  update public.enrollments n set completed_at = now()
  from public.profiles p
  where n.token_hash = private.token_hash(p_token) and n.completed_at is null
    and n.expires_at > now() and p.user_id = n.user_id and p.use_face
  returning n.user_id into target;
  if target is null then
    raise exception 'This link has expired. Start again on your computer.' using errcode = '22023';
  end if;
  if jsonb_typeof(p_faces) is distinct from 'array' or jsonb_array_length(p_faces) <> 3 then
    raise exception 'Exactly three selfies are needed.' using errcode = '22023';
  end if;
  delete from public.face_signatures where user_id = target;
  insert into public.face_signatures (user_id, angle, embedding)
    select target, n, v from private.parse_faces(p_faces, 3) with ordinality as f (v, n);
  if exists (
    select 1 from public.face_signatures a
    join public.face_signatures b on b.user_id = a.user_id and b.angle > 1
    where a.user_id = target and a.angle = 1 and a.embedding operator(extensions.<=>) b.embedding
      > (select value from private.settings where key = 'selfie_distance')
  ) then
    raise exception 'The selfies do not look like the same person. Please take them again.'
      using errcode = '22023';
  end if;
  perform private.mark_rescan(target);
end $$;

create or replace function public.match_faces(p_photo uuid, p_faces jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.uid();
  ev uuid; f extensions.vector; hit uuid; missed int := 0; n int := 0;
  near_user uuid; near_dist double precision;
  -- Taken before comparing, so a change during matching triggers another scan.
  started timestamptz := clock_timestamp();
  max_distance double precision;
begin
  select p.event_id into ev from public.photos p
    join public.profiles pr on pr.user_id = p.owner_id
    where p.id = p_photo and p.owner_id = me and pr.match_uploads for update of p;
  if ev is null then
    raise exception 'Matching is not allowed for this photo.' using errcode = '42501';
  end if;
  perform private.require_member(ev);
  select value into max_distance from private.settings where key = 'match_distance';
  delete from private.match_log where photo_id = p_photo;
  for f in select * from private.parse_faces(p_faces, 60) loop
    n := n + 1;
    near_user := null; near_dist := null;
    select s.user_id, s.embedding operator(extensions.<=>) f into near_user, near_dist
      from public.face_signatures s
      join public.event_members m on m.user_id = s.user_id and m.event_id = ev
      join public.profiles pr on pr.user_id = s.user_id and pr.use_face
      order by s.embedding operator(extensions.<=>) f limit 1;
    insert into private.match_log (photo_id, face, nearest_user, distance)
      values (p_photo, n, near_user, near_dist);
    hit := case when near_dist < max_distance then near_user end;
    if hit is null then
      missed := missed + 1;
    else
      insert into public.deliveries (photo_id, user_id) values (p_photo, hit)
        on conflict do nothing;
    end if;
  end loop;
  update public.photos set unsolved_faces = missed, scanned_at = started,
    status = case when exists (select 1 from public.deliveries where photo_id = p_photo)
      then 'delivered' else 'no_match' end
  where id = p_photo;
end $$;

-- Check every photo again with the new model.
update public.photos set scanned_at = null;
