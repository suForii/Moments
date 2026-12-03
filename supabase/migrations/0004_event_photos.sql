-- Event photos: pictures with no people in them (food, a skyline, the venue) that the
-- uploader chooses to share with everyone in the album. Nothing is shared automatically:
-- a photo where no face was found is only suggested to its uploader. Photos with faces
-- can never be shared this way, so the promise "only the people in a photo get it" holds.

alter table public.photos
  add column face_count int,
  add column shared boolean not null default false,
  add constraint shared_only_without_faces check (not shared or face_count = 0);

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
  update public.photos set unsolved_faces = missed, scanned_at = started, face_count = n,
    -- A shared photo that turns out to have people in it stops being shared.
    shared = shared and n = 0,
    status = case when exists (select 1 from public.deliveries where photo_id = p_photo)
      then 'delivered' else 'no_match' end
  where id = p_photo;
end $$;

-- Shares or unshares the caller's own photos. Only photos checked and found to have
-- no faces can be shared; others are skipped. Returns how many photos changed.
create function public.share_photos(p_ids uuid[], p_shared boolean) returns int
language plpgsql security definer set search_path = '' as $$
declare me uuid := private.uid(); changed int;
begin
  update public.photos set shared = p_shared
  where id = any(p_ids) and owner_id = me and shared <> p_shared
    and (not p_shared or face_count = 0)
    and exists (select 1 from public.event_members m
      where m.event_id = photos.event_id and m.user_id = me);
  get diagnostics changed = row_count;
  return changed;
end $$;
revoke execute on function public.share_photos(uuid[], boolean) from public, anon;
grant execute on function public.share_photos(uuid[], boolean) to authenticated;

-- Your uploads, photos delivered to you, and event photos shared with the album.
-- People in a photo are listed to the uploader only.
create or replace function public.album_photos(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare me uuid := private.require_member(p_event);
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
    'id', p.id, 'eventId', p.event_id, 'name', p.name, 'date', p.taken_on,
    'location', p.location, 'status', p.status, 'mine', p.owner_id = me,
    'deliveredToMe', d.user_id is not null,
    'path', p.event_id || '/' || p.owner_id || '/' || p.id,
    'unsolved', p.owner_id = me and p.unsolved_faces > 0,
    'shared', p.shared,
    'readyToShare', p.owner_id = me and not p.shared and coalesce(p.face_count = 0, false),
    'sharedBy', case when p.shared then (select pr.name from public.profiles pr
      where pr.user_id = p.owner_id) end,
    'people', case when p.owner_id = me then coalesce((
      select jsonb_agg(jsonb_build_object('id', x.user_id, 'name', pr.name) order by pr.name)
      from public.deliveries x join public.profiles pr on pr.user_id = x.user_id
      where x.photo_id = p.id), '[]') else '[]' end
  ) order by p.created_at desc)
  from public.photos p
  left join public.deliveries d on d.photo_id = p.id and d.user_id = me
  where p.event_id = p_event and (p.owner_id = me or d.user_id is not null or p.shared)), '[]');
end $$;

-- Album members can also open the files of shared event photos.
create or replace function private.can_read_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 2) = auth.uid()::text or exists (
    select 1 from public.photos p
    where p_name in (
      p.event_id || '/' || p.owner_id || '/' || p.id || '.jpg',
      p.event_id || '/' || p.owner_id || '/' || p.id || '_t.jpg')
    and (
      exists (select 1 from public.deliveries d where d.photo_id = p.id and d.user_id = auth.uid())
      or (p.shared and exists (select 1 from public.event_members m
        where m.event_id = p.event_id and m.user_id = auth.uid()))));
$$;

-- Check existing photos again so the ones without people can be suggested.
update public.photos set scanned_at = null;
