-- Flow's whole database, for a new Supabase project. Run it once in the SQL editor.
--
-- The result is the same as running schema.sql and then every numbered file in order, which
-- scripts/sql-integration.test.cjs checks. It drops nothing, and it stops without changing
-- anything if Flow's tables are already there.
--
-- Already have a Flow database? Don't run this: apply the numbered files you're missing instead.
-- Changing the database? Add a numbered file, and make the same change here.
BEGIN;

DO $$ BEGIN
  IF to_regclass('public.rooms') IS NOT NULL THEN
    RAISE EXCEPTION 'Flow is already installed here. Apply the numbered files in sql/ that you are missing instead.';
  END IF;
END $$;

-- New tables start closed to signed-out visitors, rather than picking up Supabase's default grants.
GRANT USAGE ON SCHEMA public TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;

-- ── Tables ──────────────────────────────────────────────────────────────────
CREATE TABLE public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    display_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT profiles_display_name_length CHECK (display_name IS NULL OR char_length(display_name) <= 60)
);

CREATE TABLE public.rooms (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_code TEXT UNIQUE NOT NULL,
    is_locked BOOLEAN DEFAULT false,
    pin TEXT, -- four digits; browsers can set it but never read it
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    created_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL, -- the host
    ended_at TIMESTAMPTZ, -- an ended room keeps its tasks and history, but can't be joined, messaged or listed
    host_away BOOLEAN NOT NULL DEFAULT false,
    acting_host UUID REFERENCES auth.users(id) ON DELETE SET NULL, -- whoever hosts while the host is away
    acting_seen TIMESTAMPTZ,
    timer JSONB, -- the latest full timer state, kept by room_send()
    CONSTRAINT rooms_code_length CHECK (char_length(room_code) <= 12)
);

CREATE TABLE public.room_participants (
    room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE,
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (room_id, user_id)
);

CREATE TABLE public.room_bans (
    room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, user_id)
);

-- Wrong codes and PINs from the last ten minutes, so join_room() can throttle guessing.
CREATE TABLE public.join_failures (
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE, -- set when the code was right and the PIN wrong
    at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX join_failures_recent ON public.join_failures (user_id, at);
CREATE INDEX join_failures_room ON public.join_failures (room_id, at);

CREATE TABLE public.tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    completed BOOLEAN DEFAULT false,
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    assigned_to UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    CONSTRAINT tasks_title_length CHECK (char_length(title) BETWEEN 1 AND 200)
);

-- Finished focus blocks.
CREATE TABLE public.sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    duration_seconds INT NOT NULL,
    completed_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT sessions_duration_range CHECK (duration_seconds BETWEEN 1 AND 14400)
);

-- The study-groups board: one listing per host and per room. The host's browser keeps last_seen
-- fresh, and a listing nobody refreshes stops showing after two minutes, so nothing needs cleaning up.
CREATE TABLE public.open_rooms (
    host_id UUID PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
    host_name TEXT NOT NULL CHECK (char_length(host_name) BETWEEN 1 AND 40),
    topic TEXT NOT NULL CHECK (char_length(topic) BETWEEN 3 AND 80),
    seats INT NOT NULL CHECK (seats BETWEEN 2 AND 6),
    -- Reported by the host's browser: only live presence knows who is in the room right now.
    seats_taken INT NOT NULL DEFAULT 1 CHECK (seats_taken BETWEEN 1 AND 50),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    subject TEXT NOT NULL DEFAULT 'other',
    camera TEXT NOT NULL DEFAULT 'optional',
    vibe TEXT NOT NULL DEFAULT 'quiet',
    timer_mode TEXT,
    timer_ends_at TIMESTAMPTZ,
    closed BOOLEAN NOT NULL DEFAULT false,
    away_until TIMESTAMPTZ, -- keeps the listing up while its host has stepped away
    acting_name TEXT CHECK (acting_name IS NULL OR char_length(acting_name) <= 40),
    CONSTRAINT open_rooms_details CHECK (
        subject IN ('maths', 'science', 'programming', 'languages', 'writing', 'exams', 'other')
        AND camera IN ('on', 'optional', 'off') AND vibe IN ('quiet', 'chatty')
        AND (timer_mode IS NULL OR timer_mode IN ('focus', 'shortBreak', 'longBreak')))
);
CREATE UNIQUE INDEX open_rooms_one_per_room ON public.open_rooms (room_id);

-- Groups planned for later. At start time the host opens a room, which then gets its own listing.
CREATE TABLE public.planned_groups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    host_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    host_name TEXT NOT NULL CHECK (char_length(host_name) BETWEEN 1 AND 40),
    topic TEXT NOT NULL CHECK (char_length(topic) BETWEEN 3 AND 80),
    subject TEXT NOT NULL DEFAULT 'other' CHECK (subject IN ('maths', 'science', 'programming', 'languages', 'writing', 'exams', 'other')),
    camera TEXT NOT NULL DEFAULT 'optional' CHECK (camera IN ('on', 'optional', 'off')),
    vibe TEXT NOT NULL DEFAULT 'quiet' CHECK (vibe IN ('quiet', 'chatty')),
    seats INT NOT NULL CHECK (seats BETWEEN 2 AND 6),
    starts_at TIMESTAMPTZ NOT NULL,
    going INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE public.planned_group_members (
    group_id UUID NOT NULL REFERENCES public.planned_groups(id) ON DELETE CASCADE,
    user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)
);

-- Write-only for users; read them in the Supabase table editor. A report is recorded against
-- the host, so deleting a listing and posting it again does not wipe the slate.
CREATE TABLE public.reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reporter_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('open', 'planned')),
    target UUID NOT NULL,
    host_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    topic TEXT CHECK (topic IS NULL OR char_length(topic) <= 80),
    reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (reporter_id, kind, target)
);

-- One row: when the board last told its readers to refresh.
CREATE TABLE public.board_ping (id INT PRIMARY KEY CHECK (id = 1), at TIMESTAMPTZ NOT NULL);
INSERT INTO public.board_ping VALUES (1, 'epoch');

-- Assistant and TURN requests from the last day, for the quotas.
CREATE TABLE public.api_usage (
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX api_usage_recent ON public.api_usage (user_id, kind, at);
CREATE INDEX api_usage_by_kind ON public.api_usage (kind, at);

-- Who may open /stats. Make yourself the owner once, in the SQL editor:
--   INSERT INTO public.admins (user_id) SELECT id FROM auth.users WHERE email = 'you@example.com';
CREATE TABLE public.admins (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
);

-- One row per visitor, page and day. The id is random and kept by the browser: no cookies, no IP address.
CREATE TABLE public.visits (
    day DATE NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
    visitor UUID NOT NULL,
    page TEXT NOT NULL CHECK (page ~ '^[a-z0-9-]{1,32}$'),
    source TEXT CHECK (source ~ '^[a-z0-9.-]{1,100}$'),
    device TEXT NOT NULL CHECK (device IN ('touch', 'desktop')),
    signed_in BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (day, visitor, page)
);

-- Browsers the owner has opened /stats in. Their visits are left out, past ones included.
CREATE TABLE public.excluded_visitors (
    visitor UUID PRIMARY KEY
);

-- ── Who may touch which table ───────────────────────────────────────────────
-- Every table has row-level security; one without policies is simply closed.
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_bans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.join_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.open_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.planned_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.planned_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_ping ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.excluded_visitors ENABLE ROW LEVEL SECURITY;

-- Supabase grants signed-in users everything on a new table, so take that back where it matters.
REVOKE ALL ON public.room_bans, public.join_failures, public.open_rooms, public.planned_groups, public.planned_group_members,
    public.reports, public.board_ping, public.api_usage, public.admins, public.visits, public.excluded_visitors FROM authenticated;
REVOKE SELECT, INSERT ON public.rooms FROM authenticated;
REVOKE UPDATE, DELETE, TRUNCATE ON public.sessions FROM authenticated;

GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
-- Never the PIN. Only the columns the room form sends (room.ts) can be written; rooms_guard() fills in the rest.
GRANT SELECT (id, room_code, is_locked, created_at, created_by, host_away, acting_host, timer), INSERT (room_code, is_locked, pin) ON public.rooms TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.room_participants TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tasks TO authenticated;
GRANT SELECT, INSERT ON public.sessions TO authenticated;

-- The board is readable without signing in. room_id is deliberately not: the room's realtime
-- channel is named after it, so the board hands out seats through join_open_room() instead.
GRANT SELECT (id, host_id, host_name, topic, seats, seats_taken, last_seen, created_at, subject, camera, vibe, timer_mode, timer_ends_at, closed, away_until, acting_name)
    ON public.open_rooms TO anon, authenticated;
-- last_seen is never taken from the browser (see open_rooms_stamp).
GRANT INSERT (host_id, room_id, host_name, topic, seats, seats_taken, subject, camera, vibe, timer_mode, timer_ends_at, closed),
    UPDATE (host_id, room_id, host_name, topic, seats, seats_taken, subject, camera, vibe, timer_mode, timer_ends_at, closed), DELETE
    ON public.open_rooms TO authenticated;
GRANT SELECT (id, host_id, host_name, topic, subject, camera, vibe, seats, starts_at, going, created_at) ON public.planned_groups TO anon, authenticated;
GRANT INSERT (host_id, host_name, topic, subject, camera, vibe, seats, starts_at), DELETE ON public.planned_groups TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.planned_group_members TO authenticated;
GRANT INSERT (kind, target, topic, reason) ON public.reports TO authenticated;

-- ── Small helpers ───────────────────────────────────────────────────────────
-- Sends a message from the database itself to a room or the board. A failure to
-- send is never allowed to undo the change that triggered it.
CREATE FUNCTION public.flow_notify(p_topic TEXT, p_event TEXT, p_payload JSONB)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM realtime.send(p_payload, p_event, p_topic, true);
EXCEPTION WHEN OTHERS THEN NULL;
END $$;
REVOKE ALL ON FUNCTION public.flow_notify(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.room_is_open(p_room UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND ended_at IS NULL);
$$;
REVOKE ALL ON FUNCTION public.room_is_open(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.room_is_open(UUID) TO authenticated;

-- A listing is live while its host checks in, or while its host has stepped away.
CREATE FUNCTION public.listing_live(p_last_seen TIMESTAMPTZ, p_away_until TIMESTAMPTZ) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p_last_seen > now() - interval '2 minutes' OR p_away_until > now();
$$;
GRANT EXECUTE ON FUNCTION public.listing_live(TIMESTAMPTZ, TIMESTAMPTZ) TO anon, authenticated;

-- Three different people reporting the same host within a week hides everything that host has on
-- the board. Only accounts at least a day old count, so a handful of throwaway sign-ups cannot
-- take someone off the board on the spot.
CREATE FUNCTION public.is_flagged(p_host UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(DISTINCT r.reporter_id) >= 3
  FROM public.reports r JOIN auth.users u ON u.id = r.reporter_id
  WHERE r.host_id = p_host AND r.created_at > now() - interval '7 days' AND u.created_at < now() - interval '1 day';
$$;
REVOKE ALL ON FUNCTION public.is_flagged(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_flagged(UUID) TO anon, authenticated;

-- Whoever is filling in for the host must check in every 45 seconds; after 90
-- seconds of silence (a closed laptop) the next person may take over.
CREATE FUNCTION public.acting_live(p_room public.rooms) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p_room.acting_host IS NOT NULL AND p_room.acting_seen > now() - interval '90 seconds' AND NOT public.is_flagged(p_room.acting_host);
$$;

CREATE FUNCTION public.host_name_of(p_user UUID) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT left(COALESCE((SELECT NULLIF(trim(display_name), '') FROM public.profiles WHERE id = p_user), 'Someone'), 40);
$$;
REVOKE ALL ON FUNCTION public.host_name_of(UUID) FROM PUBLIC, anon, authenticated;

-- ── Rooms ───────────────────────────────────────────────────────────────────
-- A browser chooses only the code and PIN. The database sets everything else.
CREATE FUNCTION public.rooms_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF; -- migrations and the SQL editor are not users
  NEW.created_by := auth.uid();                   -- never taken from the client
  NEW.created_at := now();                        -- so the daily cap can't be dodged
  NEW.ended_at := NULL;                           -- a new room is live, its host here, with no stand-in
  NEW.host_away := false;
  NEW.acting_host := NULL;
  NEW.acting_seen := NULL;
  NEW.timer := NULL;
  IF NEW.room_code !~ '^[A-Z0-9]{6}$' THEN RAISE EXCEPTION 'Invalid room code'; END IF;
  IF NEW.pin IS NOT NULL AND NEW.pin !~ '^[0-9]{4}$' THEN RAISE EXCEPTION 'Invalid PIN'; END IF;
  NEW.is_locked := NEW.pin IS NOT NULL;
  -- One insert per account at a time, so two sent together can't both slip under the cap.
  PERFORM pg_advisory_xact_lock(hashtext('rooms_guard:' || auth.uid()::text));
  IF (SELECT count(*) FROM public.rooms WHERE created_by = auth.uid() AND created_at > now() - interval '1 day') >= 40 THEN
    RAISE EXCEPTION 'Too many rooms created today';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rooms_guard BEFORE INSERT ON public.rooms FOR EACH ROW EXECUTE FUNCTION public.rooms_guard();

-- Ending or handing over a room clears any stand-in.
CREATE FUNCTION public.clear_acting_host() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ended_at IS NOT NULL OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    NEW.host_away := false; NEW.acting_host := NULL; NEW.acting_seen := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rooms_clear_acting_host BEFORE UPDATE OF ended_at, created_by ON public.rooms FOR EACH ROW EXECUTE FUNCTION public.clear_acting_host();

-- Joins by code. A wrong code or PIN returns NULL instead of raising, because a raised error would
-- roll back the note of the failed attempt; it does not say which of the two was wrong. Ten misses
-- in ten minutes stop an account, and thirty wrong PINs close the room to newcomers for that window.
-- A host who returns gets the role, and the listing, straight back.
CREATE FUNCTION public.join_room(p_room_code TEXT, p_pin TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  room public.rooms%ROWTYPE;
  listing public.open_rooms%ROWTYPE;
  v_member BOOLEAN;
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
    PERFORM pg_advisory_xact_lock(hashtext('join_room:' || auth.uid()::text));
    DELETE FROM public.join_failures WHERE at < now() - interval '10 minutes';
    IF (SELECT count(*) FROM public.join_failures WHERE user_id = auth.uid()) >= 10 THEN
        RAISE EXCEPTION 'Too many attempts';
    END IF;

    SELECT * INTO room FROM public.rooms WHERE room_code = upper(trim(p_room_code));
    IF NOT FOUND THEN
        INSERT INTO public.join_failures (user_id) VALUES (auth.uid());
        RETURN NULL;
    END IF;
    v_member := EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = room.id AND user_id = auth.uid());
    IF room.is_locked AND NOT v_member THEN
        PERFORM pg_advisory_xact_lock(hashtext('join_room_pin:' || room.id::text));
        IF (SELECT count(*) FROM public.join_failures WHERE room_id = room.id) >= 30 THEN
            RAISE EXCEPTION 'Too many attempts';
        END IF;
        IF room.pin IS DISTINCT FROM NULLIF(trim(p_pin), '') THEN
            INSERT INTO public.join_failures (user_id, room_id) VALUES (auth.uid(), room.id);
            IF (SELECT count(*) FROM public.join_failures WHERE room_id = room.id) = 30 THEN
                PERFORM public.flow_notify('room:' || room.id::text, 'notice', jsonb_build_object('kind', 'pin-guessing'));
            END IF;
            RETURN NULL;
        END IF;
    END IF;
    IF room.ended_at IS NOT NULL THEN
        RAISE EXCEPTION 'Room ended';
    END IF;
    IF EXISTS (SELECT 1 FROM public.room_bans WHERE room_id = room.id AND user_id = auth.uid()) THEN
        RAISE EXCEPTION 'Removed from room';
    END IF;
    IF NOT v_member THEN
        SELECT * INTO listing FROM public.open_rooms WHERE room_id = room.id AND public.listing_live(last_seen, away_until);
        IF FOUND AND (listing.closed OR listing.seats_taken >= listing.seats) THEN
            RAISE EXCEPTION 'Room is full';
        END IF;
    END IF;
    INSERT INTO public.room_participants (room_id, user_id) VALUES (room.id, auth.uid()) ON CONFLICT DO NOTHING;
    -- The host is back: the role, and the listing, are theirs again.
    IF room.created_by = auth.uid() AND room.host_away THEN
        UPDATE public.rooms SET host_away = false, acting_host = NULL, acting_seen = NULL WHERE id = room.id;
        UPDATE public.open_rooms SET away_until = NULL, acting_name = NULL WHERE room_id = room.id;
        PERFORM public.flow_notify('room:' || room.id::text, 'host-changed', jsonb_build_object('host', auth.uid(), 'name', public.host_name_of(auth.uid())));
    END IF;
    RETURN room.id;
END $$;
REVOKE ALL ON FUNCTION public.join_room(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_room(TEXT, TEXT) TO authenticated;

-- What a room link leads to, checked before joining, so a link to a room that just ended can say so.
-- Anything it can't tell counts as a wrong attempt, so this tells no more than join_room() would.
CREATE FUNCTION public.room_link_status(p_room_code TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  room public.rooms%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('join_room:' || auth.uid()::text));
  DELETE FROM public.join_failures WHERE at < now() - interval '10 minutes';
  IF (SELECT count(*) FROM public.join_failures WHERE user_id = auth.uid()) >= 10 THEN
    RAISE EXCEPTION 'Too many attempts';
  END IF;
  SELECT * INTO room FROM public.rooms WHERE room_code = upper(trim(p_room_code));
  IF FOUND AND NOT (room.is_locked AND NOT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = room.id AND user_id = auth.uid())) THEN
    IF room.ended_at IS NULL THEN RETURN jsonb_build_object('status', 'open'); END IF;
    IF room.ended_at > now() - interval '15 minutes' THEN
      RETURN jsonb_build_object('status', 'ended', 'minutes', floor(extract(epoch FROM now() - room.ended_at) / 60)::int);
    END IF;
  END IF;
  INSERT INTO public.join_failures (user_id) VALUES (auth.uid());
  RETURN jsonb_build_object('status', 'unknown');
END $$;
REVOKE ALL ON FUNCTION public.room_link_status(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.room_link_status(TEXT) TO authenticated;

-- Removes someone from a room for good: they lose access to its tasks and cannot rejoin.
CREATE FUNCTION public.remove_participant(p_room UUID, p_user UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND created_by = auth.uid()) THEN
    RAISE EXCEPTION 'Only the host can remove someone';
  END IF;
  IF p_user = auth.uid() THEN
    RAISE EXCEPTION 'The host cannot remove themselves';
  END IF;
  DELETE FROM public.room_participants WHERE room_id = p_room AND user_id = p_user;
  INSERT INTO public.room_bans (room_id, user_id) VALUES (p_room, p_user) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.remove_participant(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_participant(UUID, UUID) TO authenticated;

CREATE FUNCTION public.end_room(p_room UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND created_by = auth.uid() AND ended_at IS NULL) THEN
    RAISE EXCEPTION 'Only the host can end the room';
  END IF;
  UPDATE public.rooms SET ended_at = now() WHERE id = p_room;
  DELETE FROM public.open_rooms WHERE room_id = p_room;
  PERFORM public.flow_notify('room:' || p_room::text, 'room-ended', '{}'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.end_room(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.end_room(UUID) TO authenticated;

-- The room, and its board listing if it has one, pass to someone who is in it.
CREATE FUNCTION public.transfer_host(p_room UUID, p_user UUID)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name TEXT;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND created_by = auth.uid() AND ended_at IS NULL) THEN
    RAISE EXCEPTION 'Only the host can hand over the room';
  END IF;
  IF p_user = auth.uid() OR NOT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = p_room AND user_id = p_user)
     OR EXISTS (SELECT 1 FROM public.room_bans WHERE room_id = p_room AND user_id = p_user) THEN
    RAISE EXCEPTION 'They are not in this room';
  END IF;
  SELECT COALESCE(NULLIF(trim(display_name), ''), 'Host') INTO v_name FROM public.profiles WHERE id = p_user;
  v_name := left(COALESCE(v_name, 'Host'), 40);
  UPDATE public.rooms SET created_by = p_user WHERE id = p_room;
  -- One listing per host. If they already list another room, that listing is
  -- theirs and is left alone; this room comes off the board instead.
  IF EXISTS (SELECT 1 FROM public.open_rooms WHERE host_id = p_user AND room_id <> p_room) THEN
    DELETE FROM public.open_rooms WHERE room_id = p_room;
  ELSE
    UPDATE public.open_rooms SET host_id = p_user, host_name = v_name WHERE room_id = p_room;
  END IF;
  PERFORM public.flow_notify('room:' || p_room::text, 'host-changed', jsonb_build_object('host', p_user, 'name', v_name));
  RETURN v_name;
END $$;
REVOKE ALL ON FUNCTION public.transfer_host(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_host(UUID, UUID) TO authenticated;

-- ── Stepping away, and hosting for now ──────────────────────────────────────
-- The room stays open, and on the board for up to eight hours, with the host's seat kept.
CREATE FUNCTION public.step_away(p_room UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND created_by = auth.uid() AND ended_at IS NULL) THEN
    RAISE EXCEPTION 'Only the host can step away';
  END IF;
  UPDATE public.rooms SET host_away = true, acting_host = NULL, acting_seen = NULL WHERE id = p_room;
  -- Their seat stays counted, so it is free when they come back.
  UPDATE public.open_rooms SET away_until = now() + interval '8 hours', acting_name = NULL WHERE room_id = p_room;
  PERFORM public.flow_notify('room:' || p_room::text, 'host-changed', jsonb_build_object('host', '', 'name', ''));
END $$;
REVOKE ALL ON FUNCTION public.step_away(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.step_away(UUID) TO authenticated;

-- Only while the host is away, and only if nobody else is already hosting.
-- The row lock makes two people asking at once take turns: the second sees the first.
CREATE FUNCTION public.claim_host(p_room UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_room public.rooms%ROWTYPE;
  v_name TEXT;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = p_room AND user_id = auth.uid())
     OR EXISTS (SELECT 1 FROM public.room_bans WHERE room_id = p_room AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not in this room';
  END IF;
  -- Someone reported off the board is not put back on it as a host.
  IF public.is_flagged(auth.uid()) THEN RETURN false; END IF;
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room FOR UPDATE;
  IF v_room.ended_at IS NOT NULL OR NOT v_room.host_away OR v_room.created_by = auth.uid() THEN RETURN false; END IF;
  IF v_room.acting_host = auth.uid() THEN
    UPDATE public.rooms SET acting_seen = now() WHERE id = p_room;
    RETURN true;
  END IF;
  IF public.acting_live(v_room) THEN RETURN false; END IF;
  v_name := public.host_name_of(auth.uid());
  UPDATE public.rooms SET acting_host = auth.uid(), acting_seen = now() WHERE id = p_room;
  UPDATE public.open_rooms SET acting_name = v_name WHERE room_id = p_room;
  PERFORM public.flow_notify('room:' || p_room::text, 'host-changed', jsonb_build_object('host', auth.uid(), 'name', v_name));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.claim_host(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_host(UUID) TO authenticated;

-- Whoever hosts for now keeps the listing's seat count and clock current.
CREATE FUNCTION public.room_checkin(p_room UUID, p_seats_taken INT, p_timer_mode TEXT, p_timer_ends_at TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.rooms SET acting_seen = now()
  WHERE id = p_room AND host_away AND acting_host = auth.uid() AND ended_at IS NULL AND NOT public.is_flagged(auth.uid())
    AND EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = p_room AND user_id = auth.uid());
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.open_rooms SET seats_taken = LEAST(GREATEST(p_seats_taken, 1), seats),
    timer_mode = CASE WHEN p_timer_mode IN ('focus', 'shortBreak', 'longBreak') THEN p_timer_mode END, timer_ends_at = p_timer_ends_at
  WHERE room_id = p_room;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.room_checkin(UUID, INT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.room_checkin(UUID, INT, TEXT, TIMESTAMPTZ) TO authenticated;

-- Whoever hosts for now is leaving: the next person may take over.
CREATE FUNCTION public.release_host(p_room UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.rooms SET acting_host = NULL, acting_seen = NULL WHERE id = p_room AND acting_host = auth.uid();
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.open_rooms SET acting_name = NULL, seats_taken = GREATEST(seats_taken - 1, 1) WHERE room_id = p_room;
  PERFORM public.flow_notify('room:' || p_room::text, 'host-changed', jsonb_build_object('host', '', 'name', ''));
END $$;
REVOKE ALL ON FUNCTION public.release_host(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_host(UUID) TO authenticated;

-- ── Room messages ───────────────────────────────────────────────────────────
-- Only whoever hosts the room right now may change its timer.
CREATE FUNCTION public.runs_timer(p_room UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.rooms r
    WHERE r.id = p_room AND (
      (r.created_by = auth.uid() AND NOT r.host_away)
      OR (r.host_away AND r.acting_host = auth.uid() AND public.acting_live(r))
    )
  );
$$;
REVOKE ALL ON FUNCTION public.runs_timer(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.runs_timer(UUID) TO authenticated;

-- Chat, timer changes, call setup, and the rest go through here. Only members can send, only known
-- kinds of message, and "from" is always the real sender, whatever the browser put in the payload.
CREATE FUNCTION public.room_send(p_room UUID, p_event TEXT, p_payload JSONB)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = p_room AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Not in this room';
  END IF;
  IF NOT public.room_is_open(p_room) THEN
    RAISE EXCEPTION 'Room ended';
  END IF;
  IF p_event NOT IN ('signal', 'timer-updated', 'chat-message', 'reaction', 'presence-heartbeat', 'youtube-sync', 'audio-sync', 'bye', 'removed') THEN
    RAISE EXCEPTION 'Unknown message';
  END IF;
  IF p_event = 'removed' AND NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = p_room AND created_by = auth.uid()) THEN
    RAISE EXCEPTION 'Only the host can remove someone';
  END IF;
  IF p_event = 'timer-updated' AND NOT public.runs_timer(p_room) THEN
    RAISE EXCEPTION 'Only the host can change the timer';
  END IF;
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object' OR octet_length(p_payload::text) > 24000 THEN
    RAISE EXCEPTION 'Invalid message';
  END IF;
  -- A full timer state (not the time-only corrections) is kept on the room, with only the
  -- timer's own fields, its version, and when it was sent by the server's clock.
  IF p_event = 'timer-updated' AND p_payload ? 'isRunning' AND p_payload ? 'mode' THEN
    UPDATE public.rooms SET timer = (
      SELECT jsonb_object_agg(key, value) FROM jsonb_each(p_payload)
      WHERE key IN ('mode', 'timeLeft', 'isRunning', 'duration', 'sessionCount', 'durations', 'autoAdvance', 'version')
    ) || jsonb_build_object('at', now(), 'by', auth.uid())
    WHERE id = p_room;
  END IF;
  PERFORM realtime.send(p_payload || jsonb_build_object('from', auth.uid()), p_event, 'room:' || p_room::text, true);
END $$;
REVOKE ALL ON FUNCTION public.room_send(UUID, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.room_send(UUID, TEXT, JSONB) TO authenticated;

-- ── Tasks and focus sessions ────────────────────────────────────────────────
CREATE FUNCTION public.tasks_limit() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (SELECT count(*) FROM public.tasks WHERE room_id::text = NEW.room_id::text) >= 500 THEN
    RAISE EXCEPTION 'This room has too many tasks';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_limit BEFORE INSERT ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.tasks_limit();

-- The time is the database's, the mode is one Flow writes, and one account can't log more than
-- 24 hours of focus, or 500 sessions, in any 24 hours.
CREATE FUNCTION public.sessions_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  recent_count INT;
  recent_seconds BIGINT;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF; -- migrations and the SQL editor are not users
  NEW.completed_at := now();                      -- saved as it ends (timer.ts), so never backdated or future
  IF NEW.mode IS NULL OR NEW.mode NOT IN ('focus', 'focus-partial') THEN RAISE EXCEPTION 'Invalid session mode'; END IF;
  IF NEW.duration_seconds IS NULL OR NEW.duration_seconds NOT BETWEEN 1 AND 7500 THEN RAISE EXCEPTION 'Invalid session length'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('sessions_guard:' || NEW.user_id::text)); -- as for rooms
  SELECT count(*), coalesce(sum(duration_seconds), 0) INTO recent_count, recent_seconds
    FROM public.sessions WHERE user_id = NEW.user_id AND completed_at > now() - interval '1 day';
  IF recent_count >= 500 OR recent_seconds + NEW.duration_seconds > 86400 THEN
    RAISE EXCEPTION 'Too much focus time logged today';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sessions_guard BEFORE INSERT ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.sessions_guard();

-- Focus time per day, in the person's own timezone. Added up here because the API returns at most
-- 1,000 rows per request.
CREATE FUNCTION public.focus_days(p_tz TEXT DEFAULT 'UTC')
RETURNS TABLE(day DATE, seconds BIGINT, completed INT) LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE
  tz TEXT := COALESCE(NULLIF(left(p_tz, 64), ''), 'UTC');
BEGIN
  IF auth.uid() IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = tz) THEN tz := 'UTC'; END IF;
  RETURN QUERY
    SELECT (s.completed_at AT TIME ZONE tz)::date, sum(s.duration_seconds)::bigint, (count(*) FILTER (WHERE s.mode = 'focus'))::int
    FROM public.sessions s
    WHERE s.user_id = auth.uid()
    GROUP BY 1
    ORDER BY 1;
END $$;
REVOKE ALL ON FUNCTION public.focus_days(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.focus_days(TEXT) TO authenticated;

-- ── The study-groups board ──────────────────────────────────────────────────
-- last_seen is the server's clock, so a host can't post-date it. Someone taking a seat changes
-- seats_taken but must not keep a hostless listing alive.
CREATE FUNCTION public.open_rooms_stamp() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR auth.uid() = NEW.host_id THEN
    NEW.last_seen := now();
  ELSIF auth.uid() IS NOT NULL THEN
    NEW.last_seen := OLD.last_seen;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER open_rooms_stamp BEFORE INSERT OR UPDATE ON public.open_rooms FOR EACH ROW EXECUTE FUNCTION public.open_rooms_stamp();

-- Takes a seat in a listed room and returns its code. The seat check and the membership insert
-- happen under one row lock, so two people cannot take the last seat.
CREATE FUNCTION public.join_open_room(p_listing UUID)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_listing public.open_rooms%ROWTYPE;
  v_code TEXT;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;

  SELECT * INTO v_listing FROM public.open_rooms
  WHERE id = p_listing AND public.listing_live(last_seen, away_until) AND NOT public.is_flagged(host_id)
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Group not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.room_bans WHERE room_id = v_listing.room_id AND user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Removed from room';
  END IF;
  IF NOT public.room_is_open(v_listing.room_id) THEN
    RAISE EXCEPTION 'Group not found';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = v_listing.room_id AND user_id = auth.uid()) THEN
    IF v_listing.closed OR v_listing.seats_taken >= v_listing.seats THEN
      RAISE EXCEPTION 'Group is full';
    END IF;
    INSERT INTO public.room_participants (room_id, user_id) VALUES (v_listing.room_id, auth.uid())
    ON CONFLICT (room_id, user_id) DO NOTHING;
    UPDATE public.open_rooms SET seats_taken = seats_taken + 1 WHERE id = p_listing;
  END IF;

  SELECT room_code INTO v_code FROM public.rooms WHERE id = v_listing.room_id;
  RETURN v_code;
END $$;
REVOKE ALL ON FUNCTION public.join_open_room(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_open_room(UUID) TO authenticated;

-- Whether a room is on the board right now, for the people in it: calls in a listed room hide
-- each person's IP address by default.
CREATE FUNCTION public.room_listed(p_room UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.room_participants WHERE room_id = p_room AND user_id = auth.uid())
     AND EXISTS (SELECT 1 FROM public.open_rooms WHERE room_id = p_room AND public.listing_live(last_seen, away_until));
$$;
REVOKE ALL ON FUNCTION public.room_listed(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.room_listed(UUID) TO authenticated;

-- Whether this room's listing is yours, so a returning or new host picks up the right one.
CREATE FUNCTION public.lists_room(p_room UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.open_rooms WHERE room_id = p_room AND host_id = auth.uid());
$$;
REVOKE ALL ON FUNCTION public.lists_room(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lists_room(UUID) TO authenticated;

-- A host may have three plans ahead of them at once, so one person can't fill the board.
CREATE FUNCTION public.planned_groups_limit() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (SELECT count(*) FROM public.planned_groups WHERE host_id = NEW.host_id AND starts_at > now() - interval '2 hours') >= 3 THEN
    RAISE EXCEPTION 'Too many planned groups';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER planned_groups_limit BEFORE INSERT ON public.planned_groups FOR EACH ROW EXECUTE FUNCTION public.planned_groups_limit();

-- "going" is the host plus everyone who said they're in. Kept by the database, never set by browsers.
CREATE FUNCTION public.planned_groups_count() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_group UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN v_group := OLD.group_id; ELSE v_group := NEW.group_id; END IF;
  UPDATE public.planned_groups g SET going = 1 + (SELECT count(*) FROM public.planned_group_members m WHERE m.group_id = v_group AND m.user_id <> g.host_id)
  WHERE g.id = v_group;
  RETURN NULL;
END $$;
CREATE TRIGGER planned_groups_count AFTER INSERT OR DELETE ON public.planned_group_members FOR EACH ROW EXECUTE FUNCTION public.planned_groups_count();

-- The database, not the reporter, decides who a report is about.
CREATE FUNCTION public.reports_resolve() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.kind = 'open' THEN
    SELECT host_id INTO NEW.host_id FROM public.open_rooms WHERE id = NEW.target;
  ELSE
    SELECT host_id INTO NEW.host_id FROM public.planned_groups WHERE id = NEW.target;
  END IF;
  IF NEW.host_id IS NULL THEN RAISE EXCEPTION 'Listing not found'; END IF;
  IF NEW.host_id = NEW.reporter_id THEN RAISE EXCEPTION 'You cannot report your own listing'; END IF;
  -- Ten reports a day is far more than honest use needs, and caps what one account can do.
  IF (SELECT count(*) FROM public.reports WHERE reporter_id = NEW.reporter_id AND created_at > now() - interval '1 day') >= 10 THEN
    RAISE EXCEPTION 'Too many reports today';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reports_resolve BEFORE INSERT ON public.reports FOR EACH ROW EXECUTE FUNCTION public.reports_resolve();

-- A change to a listing or a plan pings the private "board" channel. The ping carries nothing;
-- pages fetch the board again, through the usual policies. Never more than twice a second in total.
CREATE FUNCTION public.board_changed() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM changed_rows) THEN RETURN NULL; END IF;
  UPDATE public.board_ping SET at = now() WHERE id = 1 AND at < now() - interval '500 milliseconds';
  IF FOUND THEN PERFORM public.flow_notify('board', 'changed', '{}'::jsonb); END IF;
  RETURN NULL;
END $$;
-- A trigger with a transition table can watch only one kind of change, so one per kind.
CREATE TRIGGER open_rooms_board_insert AFTER INSERT ON public.open_rooms REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();
CREATE TRIGGER open_rooms_board_update AFTER UPDATE ON public.open_rooms REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();
CREATE TRIGGER open_rooms_board_delete AFTER DELETE ON public.open_rooms REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();
CREATE TRIGGER planned_groups_board_insert AFTER INSERT ON public.planned_groups REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();
CREATE TRIGGER planned_groups_board_update AFTER UPDATE ON public.planned_groups REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();
CREATE TRIGGER planned_groups_board_delete AFTER DELETE ON public.planned_groups REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.board_changed();

-- ── Assistant and TURN quotas ───────────────────────────────────────────────
-- Per account, plus a ceiling on the whole project; raise them here as the site grows. Only the
-- server may call this, with SUPABASE_SERVICE_ROLE_KEY.
CREATE FUNCTION public.api_allow_for(p_user UUID, p_kind TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  per_minute INT;
  per_hour INT;
  per_day INT;
  all_per_hour INT;
BEGIN
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user) THEN RAISE EXCEPTION 'Unknown account'; END IF;
  IF p_kind = 'ai' THEN per_minute := 10; per_hour := 30; per_day := 150; all_per_hour := 600;
  ELSIF p_kind = 'turn' THEN per_minute := 20; per_hour := 120; per_day := 300; all_per_hour := 3000;
  ELSE RAISE EXCEPTION 'Unknown quota';
  END IF;
  -- One request at a time per account and kind, so parallel calls cannot all pass the check before any is counted.
  PERFORM pg_advisory_xact_lock(hashtext('api_allow:' || p_user::text || ':' || p_kind));
  DELETE FROM public.api_usage WHERE at < now() - interval '1 day';
  IF (SELECT count(*) FROM public.api_usage WHERE user_id = p_user AND kind = p_kind AND at > now() - interval '1 minute') >= per_minute
     OR (SELECT count(*) FROM public.api_usage WHERE user_id = p_user AND kind = p_kind AND at > now() - interval '1 hour') >= per_hour
     OR (SELECT count(*) FROM public.api_usage WHERE user_id = p_user AND kind = p_kind) >= per_day
     -- ponytail: the project-wide count is not locked, so a burst of different accounts can pass it by a few; it is a ceiling, not an exact meter.
     OR (SELECT count(*) FROM public.api_usage WHERE kind = p_kind AND at > now() - interval '1 hour') >= all_per_hour THEN
    RETURN FALSE;
  END IF;
  INSERT INTO public.api_usage (user_id, kind) VALUES (p_user, p_kind);
  RETURN TRUE;
END $$;
REVOKE ALL ON FUNCTION public.api_allow_for(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_allow_for(UUID, TEXT) TO service_role;

-- The older version that took the caller's own token. Browsers can't call it.
CREATE FUNCTION public.api_allow(p_kind TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  RETURN public.api_allow_for(auth.uid(), p_kind);
END $$;
REVOKE ALL ON FUNCTION public.api_allow(TEXT) FROM PUBLIC, anon, authenticated;

-- ── Visits, and the owner's /stats page ─────────────────────────────────────
CREATE FUNCTION public.is_admin()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (SELECT 1 FROM public.admins WHERE user_id = auth.uid());
$$;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

-- Called by every page, signed in or not.
CREATE FUNCTION public.record_visit(p_visitor UUID, p_page TEXT, p_source TEXT, p_device TEXT, p_signed_in BOOLEAN)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_visitor IS NULL OR EXISTS (SELECT 1 FROM public.excluded_visitors WHERE visitor = p_visitor) THEN RETURN; END IF;
  -- ponytail: anyone can call this with made-up ids, so a day's rows are capped; a script can still pad one day's count up to the cap.
  IF (SELECT count(*) FROM public.visits WHERE day = (now() AT TIME ZONE 'utc')::date) >= 50000 THEN RETURN; END IF;
  INSERT INTO public.visits (visitor, page, source, device, signed_in)
  VALUES (p_visitor, p_page, nullif(lower(left(p_source, 100)), ''), p_device, coalesce(p_signed_in, false))
  ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.record_visit(UUID, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_visit(UUID, TEXT, TEXT, TEXT, BOOLEAN) TO anon, authenticated;

-- The /stats page calls this with its browser's visitor id, which stops counting that browser.
CREATE FUNCTION public.exclude_visitor(p_visitor UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  INSERT INTO public.excluded_visitors VALUES (p_visitor) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.exclude_visitor(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.exclude_visitor(UUID) TO authenticated;

-- Everything /stats shows, over the last p_days days (UTC), leaving out the owner.
CREATE FUNCTION public.platform_stats(p_days INT DEFAULT 30)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  days INT := least(greatest(coalesce(p_days, 30), 1), 365);
  today DATE := (now() AT TIME ZONE 'utc')::date;
  since DATE := today - (days - 1);
  result JSONB;
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  WITH
  people AS (SELECT * FROM auth.users u WHERE NOT EXISTS (SELECT 1 FROM public.admins a WHERE a.user_id = u.id)),
  seen AS (SELECT * FROM public.visits v WHERE NOT EXISTS (SELECT 1 FROM public.excluded_visitors e WHERE e.visitor = v.visitor)),
  focus AS (SELECT s.* FROM public.sessions s JOIN people p ON p.id = s.user_id WHERE s.mode LIKE 'focus%'),
  series AS (SELECT generate_series(since, today, interval '1 day')::date AS day)
  SELECT jsonb_build_object(
    'days', days,
    'accounts', (SELECT jsonb_build_object(
        'total', count(*),
        'verified', count(*) FILTER (WHERE email_confirmed_at IS NOT NULL),
        'new', count(*) FILTER (WHERE created_at >= since),
        'new_verified', count(*) FILTER (WHERE created_at >= since AND email_confirmed_at IS NOT NULL),
        'signed_in', count(*) FILTER (WHERE last_sign_in_at >= since)) FROM people),
    'visitors', jsonb_build_object(
        'today', (SELECT count(DISTINCT visitor) FROM seen WHERE day = today),
        'week', (SELECT count(DISTINCT visitor) FROM seen WHERE day > today - 7),
        'period', (SELECT count(DISTINCT visitor) FROM seen WHERE day >= since),
        'all_time', (SELECT count(DISTINCT visitor) FROM seen),
        'page_views', (SELECT count(*) FROM seen WHERE day >= since),
        'returning', (SELECT count(*) FROM (SELECT visitor FROM seen WHERE day >= since GROUP BY visitor HAVING count(DISTINCT day) > 1) r)),
    'study', jsonb_build_object(
        'studiers', (SELECT count(DISTINCT user_id) FROM focus WHERE completed_at >= since),
        'studiers_all_time', (SELECT count(DISTINCT user_id) FROM focus),
        'regulars', (SELECT count(*) FROM (SELECT user_id FROM focus WHERE completed_at >= since GROUP BY user_id HAVING count(DISTINCT completed_at::date) >= 3) r),
        'focus_hours', (SELECT round(coalesce(sum(duration_seconds), 0) / 3600.0, 1) FROM focus WHERE completed_at >= since),
        'focus_hours_all_time', (SELECT round(coalesce(sum(duration_seconds), 0) / 3600.0, 1) FROM focus),
        'sessions', (SELECT count(*) FROM focus WHERE completed_at >= since AND mode = 'focus'),
        'average_minutes', (SELECT round(coalesce(avg(duration_seconds), 0) / 60.0, 1) FROM focus WHERE completed_at >= since),
        'rooms', (SELECT count(*) FROM public.rooms r WHERE r.created_at >= since AND (r.created_by IS NULL OR r.created_by IN (SELECT id FROM people))),
        'rooms_all_time', (SELECT count(*) FROM public.rooms r WHERE r.created_by IS NULL OR r.created_by IN (SELECT id FROM people)),
        'tasks', (SELECT count(*) FROM public.tasks t WHERE t.created_at >= since AND t.created_by IN (SELECT id FROM people)),
        'tasks_done', (SELECT count(*) FROM public.tasks t WHERE t.created_at >= since AND t.completed AND t.created_by IN (SELECT id FROM people)),
        'groups_open_now', (SELECT count(*) FROM public.open_rooms o WHERE o.last_seen > now() - interval '2 minutes' AND o.host_id IN (SELECT id FROM people)),
        'groups_planned', (SELECT count(*) FROM public.planned_groups g WHERE g.starts_at > now() AND g.host_id IN (SELECT id FROM people))),
    'daily', (SELECT jsonb_agg(jsonb_build_object(
        'day', d.day,
        'visitors', (SELECT count(DISTINCT visitor) FROM seen WHERE seen.day = d.day),
        'signups', (SELECT count(*) FROM people WHERE created_at::date = d.day),
        'studiers', (SELECT count(DISTINCT user_id) FROM focus WHERE completed_at::date = d.day),
        'focus_hours', (SELECT round(coalesce(sum(duration_seconds), 0) / 3600.0, 1) FROM focus WHERE completed_at::date = d.day)
      ) ORDER BY d.day) FROM series d),
    'pages', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', page, 'visitors', n) ORDER BY n DESC, page), '[]') FROM
        (SELECT page, count(DISTINCT visitor) n FROM seen WHERE day >= since GROUP BY page) x),
    'sources', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', source, 'visitors', n) ORDER BY n DESC, source), '[]') FROM
        (SELECT coalesce(source, 'direct') source, count(DISTINCT visitor) n FROM seen WHERE day >= since GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10) x),
    'devices', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', device, 'visitors', n) ORDER BY n DESC, device), '[]') FROM
        (SELECT device, count(DISTINCT visitor) n FROM seen WHERE day >= since GROUP BY device) x)
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.platform_stats(INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_stats(INT) TO authenticated;

-- Every account: who signed up, whether they verified, and how much they study.
CREATE FUNCTION public.platform_accounts()
RETURNS TABLE(email TEXT, provider TEXT, joined TIMESTAMPTZ, verified BOOLEAN, last_sign_in TIMESTAMPTZ,
              focus_hours NUMERIC, study_days INT, last_studied TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  RETURN QUERY
    SELECT u.email::text, coalesce(u.raw_app_meta_data->>'provider', 'email'), u.created_at, u.email_confirmed_at IS NOT NULL, u.last_sign_in_at,
           round(coalesce(sum(s.duration_seconds), 0) / 3600.0, 1), count(DISTINCT s.completed_at::date)::int, max(s.completed_at)
    FROM auth.users u
    LEFT JOIN public.sessions s ON s.user_id = u.id AND s.mode LIKE 'focus%'
    WHERE NOT EXISTS (SELECT 1 FROM public.admins a WHERE a.user_id = u.id)
    GROUP BY u.id
    ORDER BY u.created_at DESC
    -- ponytail: newest 2,000 only; page through them if Flow ever outgrows that.
    LIMIT 2000;
END $$;
REVOKE ALL ON FUNCTION public.platform_accounts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_accounts() TO authenticated;

-- One public number for the README badge. Nothing else about visits leaves the database.
CREATE FUNCTION public.visitor_count()
RETURNS BIGINT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(DISTINCT v.visitor) FROM public.visits v
  WHERE NOT EXISTS (SELECT 1 FROM public.excluded_visitors e WHERE e.visitor = v.visitor);
$$;
REVOKE ALL ON FUNCTION public.visitor_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.visitor_count() TO anon, authenticated;

-- ── Row-level security policies ─────────────────────────────────────────────
-- A profile is only read by its owner; names reach others through realtime presence.
CREATE POLICY profiles_select_own ON public.profiles FOR SELECT TO authenticated USING (id = auth.uid());
CREATE POLICY profiles_insert_own ON public.profiles FOR INSERT TO authenticated WITH CHECK (id = auth.uid());
CREATE POLICY profiles_update_own ON public.profiles FOR UPDATE TO authenticated USING (id = auth.uid()) WITH CHECK (id = auth.uid());

CREATE POLICY rooms_select_member ON public.rooms FOR SELECT TO authenticated USING (
    created_by = auth.uid()
    OR EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id = rooms.id AND p.user_id = auth.uid())
);
CREATE POLICY rooms_insert_own ON public.rooms FOR INSERT TO authenticated WITH CHECK (created_by = auth.uid());

-- No insert policy: people become members only through join_room() and join_open_room().
CREATE POLICY participants_select ON public.room_participants FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY participants_delete ON public.room_participants FOR DELETE TO authenticated USING (user_id = auth.uid());

-- (The ::text casts match sql/004, which also serves databases with TEXT room ids.)
CREATE POLICY tasks_select ON public.tasks FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = tasks.room_id::text AND p.user_id = auth.uid())
);
CREATE POLICY tasks_insert ON public.tasks FOR INSERT TO authenticated WITH CHECK (
    created_by = auth.uid() AND EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = tasks.room_id::text AND p.user_id = auth.uid())
);
CREATE POLICY tasks_update ON public.tasks FOR UPDATE TO authenticated USING (
    EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = tasks.room_id::text AND p.user_id = auth.uid())
) WITH CHECK (
    EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = tasks.room_id::text AND p.user_id = auth.uid())
);
CREATE POLICY tasks_delete ON public.tasks FOR DELETE TO authenticated USING (
    EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = tasks.room_id::text AND p.user_id = auth.uid())
);

CREATE POLICY sessions_select_own ON public.sessions FOR SELECT TO authenticated USING (
    auth.uid() = user_id AND EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = sessions.room_id::text AND p.user_id = auth.uid())
);
CREATE POLICY sessions_insert_own ON public.sessions FOR INSERT TO authenticated WITH CHECK (
    auth.uid() = user_id AND EXISTS (SELECT 1 FROM public.room_participants p WHERE p.room_id::text = sessions.room_id::text AND p.user_id = auth.uid())
);

CREATE POLICY open_rooms_select ON public.open_rooms FOR SELECT TO anon, authenticated
    USING ((public.listing_live(last_seen, away_until) AND NOT public.is_flagged(host_id)) OR host_id = auth.uid());
-- Only the room's creator may list it, while they are in it, and never a PIN-locked room.
CREATE POLICY open_rooms_insert ON public.open_rooms FOR INSERT TO authenticated WITH CHECK (
    host_id = auth.uid() AND EXISTS (
        SELECT 1 FROM public.room_participants p JOIN public.rooms r ON r.id = p.room_id
        WHERE p.room_id = open_rooms.room_id AND p.user_id = auth.uid() AND r.is_locked IS NOT TRUE
          AND (r.created_by IS NULL OR r.created_by = auth.uid())
    )
);
CREATE POLICY open_rooms_update ON public.open_rooms FOR UPDATE TO authenticated USING (host_id = auth.uid()) WITH CHECK (
    host_id = auth.uid() AND EXISTS (
        SELECT 1 FROM public.room_participants p JOIN public.rooms r ON r.id = p.room_id
        WHERE p.room_id = open_rooms.room_id AND p.user_id = auth.uid() AND r.is_locked IS NOT TRUE
          AND (r.created_by IS NULL OR r.created_by = auth.uid())
    )
);
CREATE POLICY open_rooms_delete ON public.open_rooms FOR DELETE TO authenticated USING (host_id = auth.uid());

CREATE POLICY planned_select ON public.planned_groups FOR SELECT TO anon, authenticated
    USING ((starts_at > now() - interval '2 hours' AND NOT public.is_flagged(host_id)) OR host_id = auth.uid());
CREATE POLICY planned_insert ON public.planned_groups FOR INSERT TO authenticated
    WITH CHECK (host_id = auth.uid() AND starts_at > now() - interval '5 minutes' AND starts_at < now() + interval '14 days');
CREATE POLICY planned_delete ON public.planned_groups FOR DELETE TO authenticated USING (host_id = auth.uid());

CREATE POLICY planned_members_select ON public.planned_group_members FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY planned_members_insert ON public.planned_group_members FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY planned_members_delete ON public.planned_group_members FOR DELETE TO authenticated USING (user_id = auth.uid());

CREATE POLICY reports_insert ON public.reports FOR INSERT TO authenticated WITH CHECK (reporter_id = auth.uid());

-- ── Realtime ────────────────────────────────────────────────────────────────
-- Anyone may listen on the board channel (the board itself is public); nobody may send on it.
CREATE POLICY flow_board_receive ON realtime.messages FOR SELECT TO anon, authenticated
    USING (realtime.messages.extension = 'broadcast' AND (SELECT realtime.topic()) = 'board');
-- Room channels are for members of rooms that are still open. They send only presence directly;
-- every other message goes through room_send(), which stamps the real sender.
CREATE POLICY flow_room_receive ON realtime.messages FOR SELECT TO authenticated USING (
    realtime.messages.extension IN ('broadcast', 'presence') AND EXISTS (
        SELECT 1 FROM public.room_participants p
        WHERE p.user_id = (SELECT auth.uid()) AND 'room:' || p.room_id::text = (SELECT realtime.topic())
          AND public.room_is_open(p.room_id)
    )
);
CREATE POLICY flow_room_send ON realtime.messages FOR INSERT TO authenticated WITH CHECK (
    realtime.messages.extension = 'presence' AND EXISTS (
        SELECT 1 FROM public.room_participants p
        WHERE p.user_id = (SELECT auth.uid()) AND 'room:' || p.room_id::text = (SELECT realtime.topic())
          AND public.room_is_open(p.room_id)
    )
);

ALTER TABLE public.tasks REPLICA IDENTITY FULL;
ALTER TABLE public.rooms REPLICA IDENTITY FULL;
ALTER TABLE public.sessions REPLICA IDENTITY FULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;
ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks, public.open_rooms, public.planned_groups;

COMMIT;
