-- Closed-test diagnostics: record how close each face in an album photo came to the
-- nearest album member's selfie, so the match threshold can be tuned on real photos.
-- Only distances are kept, never face data. Drop this table before a public launch.

create table private.match_log (
  photo_id uuid not null references public.photos (id) on delete cascade,
  face int not null,
  nearest_user uuid references auth.users (id) on delete cascade,
  distance double precision,
  logged_at timestamptz not null default now()
);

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
    select s.user_id, s.embedding operator(extensions.<->) f into near_user, near_dist
      from public.face_signatures s
      join public.event_members m on m.user_id = s.user_id and m.event_id = ev
      join public.profiles pr on pr.user_id = s.user_id and pr.use_face
      order by s.embedding operator(extensions.<->) f limit 1;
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

-- Scan every photo again with logging on. Each uploader's browser does this the next
-- time they open the album.
update public.photos set scanned_at = null;
