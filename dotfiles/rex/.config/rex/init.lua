-- Rex defaults, plus the dev layout action (Rex counterpart of bin/dev; bin/rr calls it for new sessions)
-- and a project picker (cmd+shift+o)
local SHELL = "com.superlogical.terminal.shell"

-- The focused terminal's folder, from its file://host/path report
local function block_dir(block_id)
  local r = rex.block.call("com.superlogical.terminal", "pwd", { block_id = block_id })
  if not (r and r.pwd) then return nil end
  local path = r.pwd:gsub("^file://[^/]*", "")
  return (path:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
end

-- A shell that types `input` at its prompt, so the shell stays after Ctrl-C
local function term(dir, input)
  return rex.layout.block{
    flavor = SHELL,
    options = { cwd = dir, initial_input = input and (input .. "\r") or nil },
  }
end

local function must(result, err)
  if err ~= nil then error(err, 0) end
  return result
end

local function name_of(dir)
  return dir:match("([^/]+)/*$") or dir
end

-- editor (nvim), dev (pi 75% | dev server, shell), git (lazygit); the editor is index 1
local function dev_windows(dir)
  return {
    { window_label = "editor", layout = term(dir, "v .") },
    { window_label = "dev", layout = rex.layout.horizontal(0.75,
      term(dir, "a -c"),
      rex.layout.vertical(0.5, term(dir, "dev --run-server"), term(dir))) },
    { window_label = "git", layout = term(dir, "lazygit") },
  }
end

rex.action{
  name = "dev_layout",
  title = "Dev Layout",
  description = "Tabs editor (nvim), dev (pi 75% | dev server, shell) and git (lazygit) in the focused pane's folder",
  keywords = "dev workspace project",
  args = { dir = "string?" },
  run = function(ctx, args)
    local dir = args.dir or (ctx.block_id and block_dir(ctx.block_id))
    if not dir then error("no folder: pass dir=PATH", 0) end

    -- A fresh session (one pane) is replaced; otherwise the tabs are added beside existing work
    local old = must(rex.session.view{})
    local fresh = #must(rex.session.list_blocks{}).blocks == 1

    local editor
    for i, w in ipairs(dev_windows(dir)) do
      local made = must(rex.session.new_window{ window_label = w.window_label, layout = w.layout, focus = i == 1 })
      editor = editor or made
    end

    if fresh then
      for _, w in ipairs(old.windows or {}) do must(rex.session.close_window{ window_id = w.window_id }) end
      must(rex.session.set_label{ label = name_of(dir) })
    end
    must(rex.session.focus_window{ window_id = editor.window_id })
    return { window_id = editor.window_id }
  end,
}

-- Folders from z's history (~/.z: path|rank|time), most used first
local function recent_dirs()
  local r = rex.exec({ "sh", "-c", 'sort -t"|" -k2,2nr "$HOME/.z" | cut -d"|" -f1' }, { timeout = 5 })
  local dirs = {}
  for dir in ((r and r.stdout) or ""):gmatch("[^\n]+") do
    if #dirs < 2000 then dirs[#dirs + 1] = dir end
  end
  return dirs
end

rex.action{
  name = "open_project",
  title = "Open Project",
  description = "Switch to the folder's session, or create it with the dev layout",
  keywords = "project folder workspace switch z",
  args = { dir = "string?" },
  run = function(_, args)
    local dir = args.dir
    if not dir then
      local items = {}
      for _, d in ipairs(recent_dirs()) do
        items[#items + 1] = { id = d, title = name_of(d), subtitle = d, icon = "folder" }
      end
      dir = rex.ui.pick{ title = "Open project", placeholder = "Filter projects", items = items }
      if dir == nil then return end
    end
    local name = name_of(dir)

    local sid
    for _, s in ipairs(must(rex.call("session.list")).sessions or {}) do
      if s.label == name then sid = s.session_id break end
    end
    if not sid then
      local made = must(rex.call("session.create", { label = name, initial_windows = dev_windows(dir) }))
      sid = made.session_id
      -- The last initial window becomes active; start on the editor instead (focusing needs an attached session)
      must(rex.call("session.attach", { session_id = sid }))
      must(rex.call("session.focus_window", { session_id = sid, window_id = made.initial_windows[1].window_id }))
    end
    -- Raises when no app is connected (e.g. rr over ssh); the session is still ready
    local shown = pcall(rex.client.queue, "session.select", { session_id = sid })
    return { session_id = sid, shown = shown }
  end,
}

rex.bind("cmd+shift+o", "open_project")
