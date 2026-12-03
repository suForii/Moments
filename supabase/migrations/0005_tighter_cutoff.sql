-- Tighter match cutoff, and re-checks that can take a wrong match back.
--
-- In the first closed test, real matches were all 0.56 or closer, but a stranger came
-- out 0.636 from a member, just inside OpenCV's published 0.637. 0.58 keeps every real
-- match seen so far and leaves more room on the stranger side, because sending someone a
-- photo they are not in is worse than missing one.

update private.settings set value = 0.58 where key = 'match_distance';

-- Re-checking a photo now replaces the matches for everyone who is still matchable.
-- Deliveries to people who turned face matching off stay, as the privacy page promises.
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
  delete from public.deliveries d using public.profiles pr
    where d.photo_id = p_photo and pr.user_id = d.user_id and pr.use_face;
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

-- Take back matches that are no longer close enough, right away, using the logged
-- distances. People who turned face matching off keep what they already have.
delete from public.deliveries d using public.profiles pr
  where pr.user_id = d.user_id and pr.use_face
    and exists (select 1 from private.match_log l where l.photo_id = d.photo_id)
    and not exists (select 1 from private.match_log l
      where l.photo_id = d.photo_id and l.nearest_user = d.user_id and l.distance < 0.58);
update public.photos p set status = 'no_match'
  where status = 'delivered'
    and not exists (select 1 from public.deliveries d where d.photo_id = p.id);

-- Check every photo again with the new cutoff.
update public.photos set scanned_at = null;
