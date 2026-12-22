# Uptime Plot

Minimal GNOME Shell 46 extension that displays today's total uptime (awake + sleep) in the top bar and a weekly stacked bar chart (awake vs. sleep) parsed directly from `journalctl`.

## Features

- Shows today's total uptime (awake + sleep) since midnight in the top panel.
- Weekly stacked bar plot (Mon-Sun): blue for awake time, green for sleep time.
- Navigate back through all weeks available in `journalctl`.
- Adapts to the active GNOME light or dark theme.
- No background service, database, or external dependencies.

## Install

```bash
mkdir -p ~/.local/share/gnome-shell/extensions/uptime-plot@yegekucuk
cp metadata.json extension.js stylesheet.css ~/.local/share/gnome-shell/extensions/uptime-plot@yegekucuk/
gnome-extensions enable uptime-plot@yegekucuk
```

Restart GNOME Shell (`Alt+F2`, type `r`, press Enter on X11; or log out and back in on Wayland) if installing for the first time.

## License

MIT License. See [LICENSE](LICENSE).
