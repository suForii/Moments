-- Possible matches: a face that is close to a member, but not close enough to be sure, is
-- held for the uploader to confirm instead of being sent or dropped. The member sees
-- nothing until the uploader says yes, and the uploader can only confirm people the
-- matcher suggested, never pick someone themselves.

insert into private.settings (key, value) values ('suggest_distance', 0.68);

-- How a photo reached someone: found by matching, or confirmed by the uploader.
-- Re-checks replace matched deliveries but never undo a confirmation.
alter table public.deliveries
  add column source text not null default 'match' check (source in ('match', 'confirmed'));

create table public.possible_matches (
  photo_id uuid not null references public.photos on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  -- Where the face is, as fractions of the picture: [left, top, width, height].
  box jsonb,
  distance double precision not null,
  rejected boolean not null default false,
  primary key (photo_id, user_id)
);
alter table public.possible_matches enable row level security;
revoke all on public.possible_matches from anon, authenticated;

-- A box is four numbers between 0 and 1; anything else is ignored.
create function private.parse_box(p_box jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p_box) = 'array' and jsonb_array_length(p_box) = 4
    and (select bool_and(jsonb_typeof(v) = 'number' and (v::text)::float8 between 0 and 1)
         from jsonb_array_elements(p_box) v)
  then p_box end;
$$;

drop function public.match_faces(uuid, jsonb);
create function public.match_faces(p_photo uuid, p_faces jsonb, p_boxes jsonb default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.uid();
  ev uuid; f extensions.vector; hit uuid; missed int := 0; n int := 0;
  near_user uuid; near_dist double precision;
  -- Taken before comparing, so a change during matching triggers another scan.
  started timestamptz := clock_timestamp();
  max_distance double precision; maybe_distance double precision;
begin
  select p.event_id into ev from public.photos p
    join public.profiles pr on pr.user_id = p.owner_id
    where p.id = p_photo and p.owner_id = me and pr.match_uploads for update of p;
  if ev is null then
    raise exception 'Matching is not allowed for this photo.' using errcode = '42501';
  end if;
  perform private.require_member(ev);
  select value into max_distance from private.settings where key = 'match_distance';
  select value into maybe_distance from private.settings where key = 'suggest_distance';
  if jsonb_typeof(p_boxes) is distinct from 'array'
    or jsonb_array_length(p_boxes) <> jsonb_array_length(p_faces) then
    p_boxes := null;
  end if;
  delete from private.match_log where photo_id = p_photo;
  delete from public.deliveries d using public.profiles pr
    where d.photo_id = p_photo and d.source = 'match' and pr.user_id = d.user_id and pr.use_face;
  delete from public.possible_matches where photo_id = p_photo and not rejected;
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
      if near_dist < maybe_distance then
        -- Keep the closest face per person; a "no" from the uploader is remembered.
        insert into public.possible_matches (photo_id, user_id, box, distance)
          values (p_photo, near_user, private.parse_box(p_boxes -> (n - 1)), near_dist)
          on conflict (photo_id, user_id) do update
            set box = excluded.box, distance = excluded.distance
            where not possible_matches.rejected
              and excluded.distance < possible_matches.distance;
      end if;
    else
      insert into public.deliveries (photo_id, user_id) values (p_photo, hit)
        on conflict do nothing;
    end if;
  end loop;
  -- No need to ask about someone the photo already went to.
  delete from public.possible_matches pm using public.deliveries d
    where pm.photo_id = p_photo and d.photo_id = p_photo and d.user_id = pm.user_id
      and not pm.rejected;
  update public.photos set unsolved_faces = missed, scanned_at = started, face_count = n,
    -- A shared photo that turns out to have people in it stops being shared.
    shared = shared and n = 0,
    status = case when exists (select 1 from public.deliveries where photo_id = p_photo)
      then 'delivered' else 'no_match' end
  where id = p_photo;
end $$;
revoke execute on function public.match_faces(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.match_faces(uuid, jsonb, jsonb) to authenticated;

-- The uploader answers a possible match: yes sends the photo, no is remembered.
create function public.resolve_match(p_photo uuid, p_user uuid, p_confirm boolean)
returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := private.uid(); ev uuid;
begin
  select p.event_id into ev from public.photos p
    join public.possible_matches pm on pm.photo_id = p.id and pm.user_id = p_user
    join public.event_members m on m.event_id = p.event_id and m.user_id = p_user
    join public.profiles pr on pr.user_id = p_user and pr.use_face
    where p.id = p_photo and p.owner_id = me and not pm.rejected
    for update of p;
  if ev is null then
    raise exception 'There is nothing to confirm for this photo.' using errcode = '42501';
  end if;
  perform private.require_member(ev);
  if p_confirm then
    insert into public.deliveries (photo_id, user_id, source)
      values (p_photo, p_user, 'confirmed')
      on conflict (photo_id, user_id) do update set source = 'confirmed';
    delete from public.possible_matches where photo_id = p_photo and user_id = p_user;
    update public.photos set status = 'delivered' where id = p_photo;
  else
    update public.possible_matches set rejected = true
      where photo_id = p_photo and user_id = p_user;
  end if;
end $$;
revoke execute on function public.resolve_match(uuid, uuid, boolean) from public, anon;
grant execute on function public.resolve_match(uuid, uuid, boolean) to authenticated;

-- Possible matches are listed to the uploader only, for people still in the album who
-- still use face matching.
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
      where x.photo_id = p.id), '[]') else '[]' end,
    'review', case when p.owner_id = me then coalesce((
      select jsonb_agg(jsonb_build_object('id', pm.user_id, 'name', pr.name, 'box', pm.box)
        order by pm.distance)
      from public.possible_matches pm
      join public.profiles pr on pr.user_id = pm.user_id and pr.use_face
      join public.event_members m on m.event_id = p.event_id and m.user_id = pm.user_id
      where pm.photo_id = p.id and not pm.rejected
        and not exists (select 1 from public.deliveries x
          where x.photo_id = p.id and x.user_id = pm.user_id)), '[]') else '[]' end
  ) order by p.created_at desc)
  from public.photos p
  left join public.deliveries d on d.photo_id = p.id and d.user_id = me
  where p.event_id = p_event and (p.owner_id = me or d.user_id is not null or p.shared)), '[]');
end $$;

-- Ask again about photos already checked, with the new in-between zone.
update public.photos set scanned_at = null;
