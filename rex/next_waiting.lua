-- Jump to the oldest terminal waiting for user input across all Rex sessions.
-- Uses Rex's native OSC 7501 program_status directly (zero filesystem scraping).
--
-- Bind in Rex's init.lua:
--   dofile("/path/to/pi-rex-subagents/rex/next_waiting.lua")
--   rex.bind("ctrl+shift+n", "subagents_next_waiting")

local function collect_blocks(session_id)
  local blocks, first_windowed = {}, nil
  local view = rex.call("session.view", {session_id = session_id})
  if view and type(view.windows) == "table" then
    for _, win in ipairs(view.windows) do
      for _, layer in ipairs(win.layers or {}) do
        for _, block in ipairs(layer.blocks or {}) do
          if block.block_id and not first_windowed then first_windowed = block.block_id end
          if block.creator_name == "com.superlogical.terminal" and block.block_id then
            blocks[#blocks + 1] = {
              session_id = session_id,
              window_id = win.window_id,
              block_id = block.block_id,
              layer_id = layer.layer_id,
              layer_kind = layer.kind,
              layer_state = layer.state,
            }
          end
        end
      end
    end
  end
  local listed = rex.call("session.list_blocks", {session_id = session_id})
  if listed and type(listed.blocks) == "table" then
    local seen = {}
    for _, b in ipairs(blocks) do seen[b.block_id] = true end
    for _, block in ipairs(listed.blocks) do
      if block.creator_name == "com.superlogical.terminal" and block.block_id and not seen[block.block_id] then
        blocks[#blocks + 1] = {
          session_id = session_id,
          window_id = block.window_id,
          block_id = block.block_id,
        }
      end
    end
  end
  return blocks, first_windowed
end

local function civil_days(y, m, d)
  if m <= 2 then
    y = y - 1
    m = m + 12
  end
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local doy = math.floor((153 * (m - 3) + 2) / 5) + d - 1
  local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
end

local function parse_rfc3339(ts)
  if type(ts) ~= "string" then return nil, nil end
  local y, mo, d, h, mi, s, frac, tz =
    ts:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$")
  if not y then return nil, nil end
  local offset_sec = 0
  if tz ~= "Z" and tz ~= "z" and tz ~= "" then
    local sign, oh, om = tz:match("^([+-])(%d%d):?(%d%d)$")
    if not sign then return nil, nil end
    offset_sec = (tonumber(oh) * 60 + tonumber(om)) * 60
    if sign == "-" then offset_sec = -offset_sec end
  end
  local days = civil_days(tonumber(y), tonumber(mo), tonumber(d))
  local secs = days * 86400 + tonumber(h) * 3600 + tonumber(mi) * 60 + tonumber(s) - offset_sec
  local ns_str = (frac:sub(2) .. "000000000"):sub(1, 9)
  return secs, tonumber(ns_str) or 0
end

local function ts_less(a, b)
  local sa, nsa = parse_rfc3339(a)
  local sb, nsb = parse_rfc3339(b)
  if sa and sb then
    if sa ~= sb then return sa < sb end
    return nsa < nsb
  end
  return a < b
end

local function oldest_blocked_ts(session_id, block_id)
  local status = rex.call("block.method", {
    session_id = session_id,
    block_id = block_id,
    method = "com.superlogical.terminal.program_status",
    args = {},
  })
  if not status or type(status.records) ~= "table" then return nil end
  local oldest = nil
  for _, rec in ipairs(status.records) do
    if rec.state == "blocked" and type(rec.updated_at) == "string" then
      if not oldest or ts_less(rec.updated_at, oldest) then oldest = rec.updated_at end
    end
  end
  return oldest
end

local function anchor_for_session(session_id, preferred, fallback)
  if preferred then
    local resolved = rex.call("target.resolve", {kinds = {"block"}, queries = {preferred}})
    local first = resolved and resolved.results and resolved.results[1]
    if first and first.status == "resolved" and first.target and first.target.session_id == session_id then
      return preferred
    end
  end
  return fallback
end

local function next_waiting(ctx)
  local preferred = (ctx and ctx.block_id) or (rex.args and rex.args.anchor)
  local listed, err = rex.call("session.list", {})
  if not listed then return {status = "error", error = tostring(err)} end

  local candidates, session_anchors = {}, {}
  for _, s in ipairs(listed.sessions or {}) do
    local blocks, first_windowed = collect_blocks(s.session_id)
    session_anchors[s.session_id] = first_windowed
    for _, b in ipairs(blocks) do
      local since = oldest_blocked_ts(b.session_id, b.block_id)
      if since then
        b.since = since
        candidates[#candidates + 1] = b
      end
    end
  end
  table.sort(candidates, function(a, b)
    if ts_less(a.since, b.since) then return true end
    if ts_less(b.since, a.since) then return false end
    return a.block_id < b.block_id
  end)
  if #candidates == 0 then return {status = "no_waiting"} end

  local ordered = candidates
  if preferred and #candidates > 1 then
    for idx, c in ipairs(candidates) do
      if c.block_id == preferred then
        ordered = {}
        for offset = 1, #candidates do
          local pos = ((idx + offset - 1) % #candidates) + 1
          ordered[#ordered + 1] = candidates[pos]
        end
        break
      end
    end
  end

  local ok, attach_err = rex.call("session.attach_all", {event_scope = "session"})
  if not ok then return {status = "error", error = tostring(attach_err)} end

  for _, target in ipairs(ordered) do
    local win = target.window_id
    if not win then
      local anchor = anchor_for_session(target.session_id, preferred, session_anchors[target.session_id])
      if anchor then
        local moved = rex.call("session.move_block", {
          session_id = target.session_id,
          block_id = target.block_id,
          anchor_block_id = anchor,
        })
        if moved then
          local resolved = rex.call("target.resolve", {kinds = {"block"}, queries = {target.block_id}})
          local first = resolved and resolved.results and resolved.results[1]
          win = first and first.target and first.target.window_id or nil
        end
      end
    end
    if win then
      -- Pi can identify sibling agent drawers; the standalone Rex action cannot.
      if target.layer_kind == "floating" and rex.args and rex.args.defer_float then
        return {status = "float", sessionId = target.session_id, windowId = win, blockId = target.block_id}
      end
      if target.layer_id and target.layer_kind == "floating" and target.layer_state == "minimized" then
        local restored, restore_err = rex.call("session.set_layer_state", {
          session_id = target.session_id,
          layer_id = target.layer_id,
          state = "normal",
          focus = true,
        })
        if not restored then return {status = "error", error = tostring(restore_err)} end
      end
      rex.session.focus_block{session_id = target.session_id, block_id = target.block_id}
      rex.client.queue("session.select", {session_id = target.session_id, window_id = win})
      return {
        status = "selected",
        sessionId = target.session_id,
        windowId = win,
        blockId = target.block_id,
      }
    end
  end
  return {status = "no_waiting"}
end

rex.action{
  name = "subagents_next_waiting",
  title = "Next Waiting Terminal",
  description = "Jump to the oldest blocked terminal across all Rex sessions",
  run = next_waiting,
}

if rex.args then return rex.invoke("subagents_next_waiting") end
