vim.pack.add({
    { src = "https://github.com/stevearc/oil.nvim", version = "b01b38ee78db96404c139f6c8f50a44be55fe66e" },
    "https://github.com/nvim-mini/mini.nvim",
    "https://github.com/sainnhe/gruvbox-material",
    "https://github.com/mason-org/mason.nvim",
    "https://github.com/neovim/nvim-lspconfig",
}, { confirm = false })

require("mini.basics").setup()

-- Keep only settings that differ from MiniBasics.
vim.opt.writebackup = true -- Keep Neovim's protection against failed writes.
vim.opt.relativenumber = true
vim.opt.scrolloff = 4
vim.opt.confirm = true
vim.opt.expandtab = true
vim.opt.tabstop = 4
vim.opt.shiftwidth = 4
vim.opt.softtabstop = 4

vim.keymap.set("i", "jj", "<Esc>", { desc = "Exit insert mode" })
vim.keymap.set("n", "-", "<Cmd>Oil<CR>", { desc = "Open parent dir" })

vim.g.gruvbox_material_background = "hard"
vim.g.gruvbox_material_enable_italic = 1
vim.g.gruvbox_material_transparent_background = 2
vim.cmd.colorscheme("gruvbox-material")

require("mini.icons").setup()
require("mini.animate").setup()

require("oil").setup({
    default_file_explorer = true,
    delete_to_trash = true,
    skip_confirm_for_simple_edits = true,
    view_options = {
        show_hidden = true,
    },
})

local pick = require("mini.pick")
local extra = require("mini.extra")
pick.setup()
extra.setup()
require("mini.ai").setup()
require("mini.pairs").setup()
require("mini.surround").setup()
require("mini.diff").setup({
    view = { style = "sign", signs = { add = "+", change = "~", delete = "-" } },
})
require("mini.misc").setup_restore_cursor()

local indentscope = require("mini.indentscope")
indentscope.setup({
    draw = {
        animation = indentscope.gen_animation.none(),
        predicate = function(scope)
            return vim.bo.buftype == "" and not scope.body.is_incomplete
        end,
    },
})
require("mini.move").setup({
    -- Keep Alt+h/l free; tmux uses Alt+l for quick-learn.
    mappings = { left = "", right = "", line_left = "", line_right = "" },
})

vim.keymap.set("n", "<leader><leader>", pick.builtin.files, { desc = "Find files" })
vim.keymap.set("n", "<leader>/", pick.builtin.grep_live, { desc = "Search file contents" })
vim.keymap.set("n", "<leader>fg", extra.pickers.git_files, { desc = "Find Git files" })
vim.keymap.set("n", "<leader>fb", pick.builtin.buffers, { desc = "Find buffers" })
vim.keymap.set("n", "<leader>fr", extra.pickers.oldfiles, { desc = "Find recent files" })
require("mini.clue").setup({
    triggers = { { mode = "n", keys = "<Leader>" } },
    clues = { { mode = "n", keys = "<Leader>f", desc = "+Find" } },
})

require("mason").setup()
vim.lsp.enable({ "lua_ls", "vtsls" })

local save_group = vim.api.nvim_create_augroup("BareSave", { clear = true })
vim.api.nvim_create_autocmd("BufWritePre", {
    group = save_group,
    callback = function(event)
        local opts = { bufnr = event.buf, method = "textDocument/formatting" }
        if #vim.lsp.get_clients(opts) > 0 then
            vim.lsp.buf.format({ bufnr = event.buf })
        end
    end,
})
