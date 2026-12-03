import test from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../tools/local-db.mjs';

const { db, as, rpc, addUser } = await createDb();
const face = (axis, off = 0) => Array.from({ length: 128 }, (_, i) => (i === axis ? 20 + off : 0));
const selfies = (axis) => [face(axis), face(axis, 1), face(axis, -1)];
const privacy = (u, f, m) =>
  rpc(u, 'set_privacy', { p_use_face: f, p_match_uploads: m, p_version: 'v1' });
const enroll = async (u, axis) =>
  rpc(null, 'submit_enrollment', {
    p_token: await rpc(u, 'create_enrollment'),
    p_faces: selfies(axis),
  });
const addPhoto = async (u, ev) => {
  const id = crypto.randomUUID();
  await rpc(u, 'add_photo', {
    p_id: id,
    p_event: ev,
    p_name: 'a.jpg',
    p_taken_on: '2026-11-25',
    p_location: 'Here',
  });
  return id;
};
const album = (u, ev) => rpc(u, 'album_photos', { p_event: ev });
const match = (u, id, faces) => rpc(u, 'match_faces', { p_photo: id, p_faces: faces });

const ann = await addUser('ann@test', 'Ann');
const bob = await addUser('bob@test', 'Bob');
const eve = await addUser('eve@test', 'Eve');
const ev = await rpc(ann, 'create_event', {
  p_name: 'Party',
  p_date: '2026-11-25',
  p_location: 'NYC',
});
const code = (await rpc(ann, 'my_events'))[0].code;
await rpc(bob, 'join_event', { p_code: code.toLowerCase() });

test('tables and private helpers are closed to clients', async () => {
  const { rows } = await db.query(`select tablename t from pg_tables where schemaname = 'public'`);
  assert.ok(rows.length >= 8);
  for (const { t } of rows)
    for (const u of [null, ann])
      await assert.rejects(as(u, `select * from public.${t}`), /permission denied/);
  await assert.rejects(as(ann, `select * from private.settings`), /permission denied/);
  await assert.rejects(as(ann, `select private.mark_rescan($1)`, [bob]), /permission denied/);
});

test('anon can only reach the two phone functions', async () => {
  for (const fn of ['get_me', 'my_events', 'create_enrollment'])
    await assert.rejects(rpc(null, fn), /permission denied/);
  assert.equal(await rpc(null, 'enrollment_status', { p_token: 'nope' }), 'expired');
});

test('non-members are refused', async () => {
  await assert.rejects(album(eve, ev), /not a member/);
  await assert.rejects(addPhoto(eve, ev), /not a member/);
  assert.deepEqual(await rpc(eve, 'my_events'), []);
  await assert.rejects(rpc(eve, 'join_event', { p_code: 'WRONG' }), /No album/);
});

test('selfies need consent, and links are single use and expire', async () => {
  await assert.rejects(rpc(bob, 'create_enrollment'), /Turn on/);
  await privacy(bob, true, false);
  const token = await rpc(bob, 'create_enrollment');
  const send = (faces) => rpc(null, 'submit_enrollment', { p_token: token, p_faces: faces });
  await assert.rejects(send(selfies(1).slice(1)), /three/);
  await assert.rejects(send([[1], [1], [1]]), /Invalid face/);
  const blank = Array(128).fill(0);
  await assert.rejects(send([blank, blank, blank]), /Invalid face/);
  const old = Array.from({ length: 1024 }, () => 0.1);
  await assert.rejects(send([old, old, old]), /Invalid face/);
  await assert.rejects(send([face(1), face(1), face(90)]), /same person/);
  assert.equal(await rpc(null, 'enrollment_status', { p_token: token }), 'waiting');
  await send(selfies(1));
  assert.equal(await rpc(null, 'enrollment_status', { p_token: token }), 'completed');
  await assert.rejects(send(selfies(2)), /expired/);
  const late = await rpc(bob, 'create_enrollment');
  await db.query(`update public.enrollments set expires_at = now() - interval '1 second'`);
  await assert.rejects(
    rpc(null, 'submit_enrollment', { p_token: late, p_faces: selfies(2) }),
    /expired/,
  );
});

test('matching delivers privately, and only with the uploader consent', async () => {
  const id = await addPhoto(ann, ev);
  await assert.rejects(match(ann, id, [face(1)]), /not allowed/);
  assert.deepEqual(await rpc(ann, 'photos_to_scan', { p_event: ev }), []);
  await privacy(ann, false, true);
  assert.equal((await rpc(ann, 'photos_to_scan', { p_event: ev })).length, 1);
  await assert.rejects(match(bob, id, [face(1)]), /not allowed/);
  assert.deepEqual(await album(bob, ev), []);

  await match(ann, id, [face(1, 0.5), face(50)]);
  const [mine] = await album(ann, ev);
  assert.equal(mine.status, 'delivered');
  assert.equal(mine.unsolved, true);
  assert.deepEqual(
    mine.people.map((p) => p.name),
    ['Bob'],
  );
  const [got] = await album(bob, ev);
  assert.equal(got.deliveredToMe, true);
  assert.equal(got.mine, false);
  assert.deepEqual(got.people, []);
  assert.deepEqual(await rpc(ann, 'photos_to_scan', { p_event: ev }), []);

  await rpc(eve, 'join_event', { p_code: code });
  assert.deepEqual(await album(eve, ev), [], 'a member with no delivery sees nothing');
  await assert.rejects(rpc(bob, 'delete_photo', { p_id: id }), /only delete your own/);

  const file = `${ev}/${ann}/${id}.jpg`;
  await as(ann, `insert into storage.objects values ('photos', $1)`, [file]);
  const read = (u) => as(u, `select * from storage.objects where name = $1`, [file]);
  assert.equal((await read(ann)).length, 1);
  assert.equal((await read(bob)).length, 1);
  assert.equal((await read(eve)).length, 0);
  assert.equal((await as(bob, `delete from storage.objects returning 1`)).length, 0);
  for (const bad of [`${ev}/${ann}/${crypto.randomUUID()}.jpg`, `${ev}/${bob}/x.jpg`])
    await assert.rejects(
      as(bob, `insert into storage.objects values ('photos', $1)`, [bad]),
      /row-level security/,
    );
});

test('new selfies trigger a rescan; withdrawing consent deletes signatures', async () => {
  await privacy(eve, true, false);
  await enroll(eve, 50);
  const [todo] = await rpc(ann, 'photos_to_scan', { p_event: ev });
  await match(ann, todo.id, [face(1), face(50)]);
  assert.equal((await album(eve, ev)).length, 1);

  await privacy(eve, false, false);
  const { rows } = await db.query('select 1 from public.face_signatures where user_id = $1', [eve]);
  assert.equal(rows.length, 0);
  const id = await addPhoto(ann, ev);
  await match(ann, id, [face(50)]);
  assert.equal((await album(eve, ev)).length, 1, 'no new deliveries after withdrawal');
  const log = await db.query('select use_face from public.consent_log where user_id = $1', [eve]);
  assert.deepEqual(
    log.rows.map((r) => r.use_face),
    [true, false],
  );
});

test('people outside the album are never matched', async () => {
  const out = await addUser('out@test', 'Out');
  await privacy(out, true, false);
  await enroll(out, 70);
  const id = await addPhoto(ann, ev);
  await match(ann, id, [face(70)]);
  assert.equal((await album(ann, ev)).find((p) => p.id === id).status, 'no_match');
});

test('owner tools: members, code reset, removal', async () => {
  for (const [fn, args] of [
    ['album_members', { p_event: ev }],
    ['reset_code', { p_event: ev }],
    ['remove_member', { p_event: ev, p_user: eve }],
  ])
    await assert.rejects(rpc(bob, fn, args), /Only the album owner/);
  assert.equal((await rpc(ann, 'album_members', { p_event: ev })).length, 3);
  const fresh = await rpc(ann, 'reset_code', { p_event: ev });
  assert.equal(await rpc(eve, 'preview_event', { p_code: code }), null);
  assert.ok((await album(eve, ev)).length > 0);
  await assert.rejects(rpc(ann, 'remove_member', { p_event: ev, p_user: ann }), /Leave the album/);
  await rpc(ann, 'remove_member', { p_event: ev, p_user: eve });
  await assert.rejects(album(eve, ev), /not a member/);
  await assert.rejects(rpc(eve, 'join_event', { p_code: fresh }), /No album/);
  const kept = await db.query('select 1 from public.deliveries where user_id = $1', [eve]);
  assert.equal(kept.rows.length, 0);
});

test('leaving hands the album over; the last person out deletes it', async () => {
  const u1 = await addUser('u1@test', 'One'),
    u2 = await addUser('u2@test', 'Two');
  const id = await rpc(u1, 'create_event', {
    p_name: 'Trip',
    p_date: '2026-11-25',
    p_location: 'X',
  });
  await rpc(u2, 'join_event', { p_code: (await rpc(u1, 'my_events'))[0].code });
  await addPhoto(u1, id);
  const theirs = await addPhoto(u2, id);
  await rpc(u1, 'leave_event', { p_event: id });
  assert.deepEqual(await rpc(u1, 'my_events'), []);
  assert.equal((await rpc(u2, 'my_events'))[0].owner, true);
  const { rows } = await db.query('select id from public.photos where event_id = $1', [id]);
  assert.deepEqual(rows, [{ id: theirs }]);
  await rpc(u2, 'leave_event', { p_event: id });
  assert.equal((await db.query('select 1 from public.events where id = $1', [id])).rows.length, 0);
});

test('deleting an account erases everything and keeps the album for others', async () => {
  const files = await rpc(ann, 'my_files');
  assert.equal(files.length, 1);
  assert.deepEqual(await rpc(bob, 'my_files'), []);
  await assert.rejects(rpc(null, 'delete_account'), /permission denied/);
  await privacy(ann, true, true);
  await enroll(ann, 3);
  await rpc(ann, 'delete_account');
  for (const t of ['profiles', 'consent_log', 'event_members', 'face_signatures', 'enrollments'])
    assert.equal(
      (await db.query(`select 1 from public.${t} where user_id = $1`, [ann])).rows.length,
      0,
      t,
    );
  assert.equal(
    (await db.query('select 1 from public.photos where owner_id = $1', [ann])).rows.length,
    0,
  );
  assert.equal((await rpc(bob, 'my_events'))[0].owner, true);
});

test('closed-test log keeps the nearest distance for every face, matched or not', async () => {
  const t = await createDb();
  const a = await t.addUser('a@test', 'A');
  const b = await t.addUser('b@test', 'B');
  const e = await t.rpc(a, 'create_event', {
    p_name: 'Log',
    p_date: '2026-11-25',
    p_location: 'x',
  });
  await t.rpc(b, 'join_event', { p_code: (await t.rpc(a, 'my_events'))[0].code });
  for (const [u, axis] of [
    [a, 1],
    [b, 2],
  ]) {
    await t.rpc(u, 'set_privacy', { p_use_face: true, p_match_uploads: true, p_version: 'v1' });
    await t.rpc(null, 'submit_enrollment', {
      p_token: await t.rpc(u, 'create_enrollment'),
      p_faces: selfies(axis),
    });
  }
  const id = crypto.randomUUID();
  await t.rpc(a, 'add_photo', {
    p_id: id,
    p_event: e,
    p_name: 'a.jpg',
    p_taken_on: '2026-11-25',
    p_location: 'Here',
  });
  await t.rpc(a, 'match_faces', { p_photo: id, p_faces: [face(2), face(50)] });
  const { rows } = await t.db.query(
    'select face, nearest_user, distance > 0.637 far from private.match_log where photo_id = $1 order by face',
    [id],
  );
  assert.deepEqual(
    rows.map((r) => [r.face, r.nearest_user, r.far]),
    [
      [1, b, false],
      [2, rows[1].nearest_user, true],
    ],
  );
  assert.ok([a, b].includes(rows[1].nearest_user));
});

test('event photos: only no-face photos, only by choice, only for album members', async () => {
  const t = await createDb();
  const [a, b, out] = [
    await t.addUser('ea@test', 'A'),
    await t.addUser('eb@test', 'B'),
    await t.addUser('eo@test', 'Out'),
  ];
  const e = await t.rpc(a, 'create_event', { p_name: 'Ev', p_date: '2026-11-25', p_location: 'x' });
  await t.rpc(b, 'join_event', { p_code: (await t.rpc(a, 'my_events'))[0].code });
  await t.rpc(a, 'set_privacy', { p_use_face: false, p_match_uploads: true, p_version: 'v1' });
  const add = async () => {
    const id = crypto.randomUUID();
    await t.rpc(a, 'add_photo', {
      p_id: id,
      p_event: e,
      p_name: 'a.jpg',
      p_taken_on: '2026-11-25',
      p_location: 'Here',
    });
    return id;
  };
  const [sky, crowd, unchecked] = [await add(), await add(), await add()];
  await t.rpc(a, 'match_faces', { p_photo: sky, p_faces: [] });
  await t.rpc(a, 'match_faces', { p_photo: crowd, p_faces: [face(5)] });
  const view = async (u) =>
    Object.fromEntries((await t.rpc(u, 'album_photos', { p_event: e })).map((p) => [p.id, p]));

  // Nothing is shared until the uploader says so; only the no-face photo is suggested.
  let mine = await view(a);
  assert.deepEqual(
    [sky, crowd, unchecked].map((id) => mine[id].readyToShare),
    [true, false, false],
  );
  assert.deepEqual(Object.keys(await view(b)), []);

  // Photos with faces, or not checked yet, cannot be shared; someone else's cannot either.
  assert.equal(
    await t.rpc(a, 'share_photos', { p_ids: [sky, crowd, unchecked], p_shared: true }),
    1,
  );
  assert.equal(await t.rpc(b, 'share_photos', { p_ids: [crowd], p_shared: true }), 0);
  const seen = await view(b);
  assert.deepEqual(Object.keys(seen), [sky]);
  assert.equal(seen[sky].sharedBy, 'A');
  assert.equal((await view(a))[sky].readyToShare, false);

  // Members can open the shared file; people outside the album cannot.
  const file = `${e}/${a}/${sky}.jpg`;
  const canRead = async (u, name) =>
    (await t.as(u, 'select private.can_read_file($1) ok', [name]))[0].ok;
  assert.equal(await canRead(b, file), true);
  assert.equal(await canRead(out, file), false);
  assert.equal(await canRead(b, `${e}/${a}/${crowd}.jpg`), false);
  await assert.rejects(t.rpc(out, 'album_photos', { p_event: e }), /not a member/);

  // A rescan that finds a face stops sharing; unsharing hides it again.
  await t.rpc(a, 'match_faces', { p_photo: sky, p_faces: [face(6)] });
  assert.deepEqual(Object.keys(await view(b)), []);
  await t.rpc(a, 'match_faces', { p_photo: sky, p_faces: [] });
  await t.rpc(a, 'share_photos', { p_ids: [sky], p_shared: true });
  assert.equal(await t.rpc(a, 'share_photos', { p_ids: [sky], p_shared: false }), 1);
  assert.deepEqual(Object.keys(await view(b)), []);
  assert.equal(await canRead(b, file), false);
});
