-- Rex defaults, plus the dev layout action (Rex counterpart of bin/dev; bin/rr calls it for new sessions)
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

    local editor = must(rex.session.new_window{ window_label = "editor", layout = term(dir, "v .") })
    must(rex.session.new_window{
      window_label = "dev",
      focus = false,
      layout = rex.layout.horizontal(0.75,
        term(dir, "a -c"),
        rex.layout.vertical(0.5, term(dir, "dev --run-server"), term(dir))),
    })
    must(rex.session.new_window{ window_label = "git", focus = false, layout = term(dir, "lazygit") })

    if fresh then
      for _, w in ipairs(old.windows or {}) do must(rex.session.close_window{ window_id = w.window_id }) end
      must(rex.session.set_label{ label = dir:match("([^/]+)/*$") or dir })
    end
    must(rex.session.focus_window{ window_id = editor.window_id })
    return { window_id = editor.window_id }
  end,
}
