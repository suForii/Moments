-- Open albums: everyone in an album sees every photo uploaded to it. Face matching no
-- longer decides who can see a photo; it fills each member's "Photos of me". Event photos
-- (sharing no-people photos by choice) is replaced by this, so its function is removed.

drop function if exists public.share_photos(uuid[], boolean);
update public.photos set shared = false where shared;

-- Every photo in the album, for every member. Who was found in a photo, and possible
-- matches waiting for an answer, are still shown to the uploader only.
create or replace function public.album_photos(p_event uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare me uuid := private.require_member(p_event);
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
    'id', p.id, 'eventId', p.event_id, 'name', p.name, 'date', p.taken_on,
    'location', p.location, 'status', p.status, 'mine', p.owner_id = me,
    'deliveredToMe', exists (select 1 from public.deliveries d
      where d.photo_id = p.id and d.user_id = me),
    'uploadedBy', (select pr.name from public.profiles pr where pr.user_id = p.owner_id),
    'path', p.event_id || '/' || p.owner_id || '/' || p.id,
    'unsolved', p.owner_id = me and p.unsolved_faces > 0,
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
  where p.event_id = p_event), '[]');
end $$;

-- Any member of the album can open its photo files; people outside it cannot.
create or replace function private.can_read_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 2) = auth.uid()::text or exists (
    select 1 from public.photos p
    join public.event_members m on m.event_id = p.event_id and m.user_id = auth.uid()
    where p_name in (
      p.event_id || '/' || p.owner_id || '/' || p.id || '.jpg',
      p.event_id || '/' || p.owner_id || '/' || p.id || '_t.jpg'));
$$;

-- Album cards count every photo in the album.
create or replace function public.my_events() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare me uuid := private.uid();
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
    'id', e.id, 'name', e.name, 'date', e.date, 'location', e.location, 'code', e.code,
    'owner', e.owner_id = me,
    'members', (select count(*) from public.event_members x where x.event_id = e.id),
    'photos', (select count(*) from public.photos p where p.event_id = e.id)
  ) order by e.date desc, e.created_at desc)
  from public.events e join public.event_members m on m.event_id = e.id and m.user_id = me),
  '[]');
end $$;
