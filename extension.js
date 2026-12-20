import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Cairo from 'gi://cairo';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// GNOME Adwaita-inspired Blue (Awake) & Green (Sleep)
const COLOR_AWAKE = [53 / 255, 132 / 255, 228 / 255];
const COLOR_SLEEP = [46 / 255, 194 / 255, 126 / 255];

function runCommandAsync(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve(stdout ?? '');
                    else
                        resolve(stdout ?? '');
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function mondayOfWeek(date) {
    const d = startOfDay(date);
    const day = d.getDay(); // 0=Sun, 1=Mon, ...
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    return d;
}

function dateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function parseJournalDate(str) {
    // "YYYY-MM-DD HH:MM:SS" -> local Date
    const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (!m)
        return null;
    return new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        Number(m[6]),
        0
    );
}

function formatDuration(ms) {
    const totalMin = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0)
        return `${m}m`;
    if (m === 0)
        return `${h}h`;
    return `${h}h ${m}m`;
}

function formatPanelDuration(ms) {
    const totalMin = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0)
        return `${m}m`;
    return `${h}h ${String(m).padStart(2, '0')}m`;
}

function formatWeekRange(monday) {
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    const m1 = MONTH_NAMES[monday.getMonth()];
    const m2 = MONTH_NAMES[sunday.getMonth()];
    const y1 = monday.getFullYear();
    const y2 = sunday.getFullYear();

    if (y1 !== y2)
        return `${m1} ${monday.getDate()}, ${y1} – ${m2} ${sunday.getDate()}, ${y2}`;
    if (m1 !== m2)
        return `${m1} ${monday.getDate()} – ${m2} ${sunday.getDate()}, ${y1}`;
    return `${m1} ${monday.getDate()} – ${sunday.getDate()}, ${y1}`;
}

function splitIntervalsByDay(intervals) {
    const byDay = new Map();
    for (const [startMs, endMs] of intervals) {
        if (endMs <= startMs)
            continue;
        let cur = startMs;
        while (cur < endMs) {
            const curDate = new Date(cur);
            const nextMidnight = new Date(
                curDate.getFullYear(),
                curDate.getMonth(),
                curDate.getDate() + 1,
                0, 0, 0, 0
            ).getTime();
            const segEnd = Math.min(endMs, nextMidnight);
            const key = dateKey(curDate);
            byDay.set(key, (byDay.get(key) ?? 0) + (segEnd - cur));
            cur = segEnd;
        }
    }
    return byDay;
}

function drawRoundedTopRect(cr, x, y, w, h, r) {
    if (h <= 0 || w <= 0)
        return;
    const rad = Math.min(r, w / 2, h);
    cr.newPath();
    cr.moveTo(x, y + h);
    cr.lineTo(x, y + rad);
    cr.arc(x + rad, y + rad, rad, Math.PI, 1.5 * Math.PI);
    cr.lineTo(x + w - rad, y);
    cr.arc(x + w - rad, y + rad, rad, 1.5 * Math.PI, 2 * Math.PI);
    cr.lineTo(x + w, y + h);
    cr.closePath();
    cr.fill();
}

const UptimePlotIndicator = GObject.registerClass(
class UptimePlotIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Uptime Plot');

        this._boots = [];           // Array of { idx, startMs, endMs }
        this._sleepIntervals = [];  // Array of [startMs, endMs]
        this._minWeekMonday = mondayOfWeek(new Date());
        this._selectedWeekMonday = mondayOfWeek(new Date());
        this._hoverDayIndex = -1;
        this._barHitBoxes = [];
        this._isRefreshing = false;
        this._destroyed = false;

        // Top panel label
        this._panelLabel = new St.Label({
            text: '--',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'uptime-plot-panel-label',
        });
        this.add_child(this._panelLabel);

        // Build popup UI
        const menuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });

        const container = new St.BoxLayout({
            vertical: true,
            style_class: 'uptime-plot-popup',
            x_expand: true,
        });
        menuItem.add_child(container);
        this.menu.addMenuItem(menuItem);

        // Header: [<]  Dec 14 – 20, 2026  [>]
        const header = new St.BoxLayout({
            style_class: 'uptime-plot-header',
            x_expand: true,
        });

        this._prevBtn = new St.Button({
            label: '◀',
            style_class: 'uptime-plot-nav-btn',
            can_focus: true,
        });
        this._prevBtn.connect('clicked', () => this._shiftWeek(-1));

        this._weekLabel = new St.Label({
            text: formatWeekRange(this._selectedWeekMonday),
            style_class: 'uptime-plot-week-label',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._nextBtn = new St.Button({
            label: '▶',
            style_class: 'uptime-plot-nav-btn',
            can_focus: true,
        });
        this._nextBtn.connect('clicked', () => this._shiftWeek(1));

        header.add_child(this._prevBtn);
        header.add_child(this._weekLabel);
        header.add_child(this._nextBtn);
        container.add_child(header);

        // Canvas for stacked bar chart
        this._canvas = new St.DrawingArea({
            style_class: 'uptime-plot-canvas',
            reactive: true,
            x_expand: true,
        });
        this._canvas.connect('repaint', area => this._drawChart(area));
        this._canvas.connect('motion-event', (_actor, event) => this._onCanvasMotion(event));
        this._canvas.connect('leave-event', () => {
            if (this._hoverDayIndex !== -1) {
                this._hoverDayIndex = -1;
                this._updateSummaryLabel();
                this._canvas.queue_repaint();
            }
        });
        container.add_child(this._canvas);

        // Footer: legend + summary/hover line
        const footer = new St.BoxLayout({
            vertical: true,
            style_class: 'uptime-plot-footer',
            x_expand: true,
        });

        const legend = new St.BoxLayout({
            style_class: 'uptime-plot-legend',
            x_align: Clutter.ActorAlign.CENTER,
        });

        const awakeItem = new St.BoxLayout({style_class: 'uptime-plot-legend-item'});
        awakeItem.add_child(new St.Widget({
            style_class: 'uptime-plot-dot-awake',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        awakeItem.add_child(new St.Label({
            text: 'Awake',
            style_class: 'uptime-plot-legend-text',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const sleepItem = new St.BoxLayout({style_class: 'uptime-plot-legend-item'});
        sleepItem.add_child(new St.Widget({
            style_class: 'uptime-plot-dot-sleep',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        sleepItem.add_child(new St.Label({
            text: 'Sleep',
            style_class: 'uptime-plot-legend-text',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        legend.add_child(awakeItem);
        legend.add_child(sleepItem);
        footer.add_child(legend);

        this._summaryLabel = new St.Label({
            text: 'Loading...',
            style_class: 'uptime-plot-summary',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        footer.add_child(this._summaryLabel);

        container.add_child(footer);

        // Refresh data when popup opens (and reset to current week)
        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._selectedWeekMonday = mondayOfWeek(new Date());
                this._hoverDayIndex = -1;
                this._updateNavButtons();
                this._refreshData();
            }
        });

        // Initial load
        this._refreshData();

        // Update panel label every 60 seconds; refresh journal every 5 minutes
        this._tickCount = 0;
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._tickCount += 1;
            if (this._tickCount % 5 === 0)
                this._refreshData();
            else
                this._updatePanelLabel();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _refreshData() {
        if (this._isRefreshing || this._destroyed)
            return;
        this._isRefreshing = true;

        try {
            const [bootsOut, sleepOut] = await Promise.all([
                runCommandAsync(['journalctl', '--list-boots', '--no-pager']),
                runCommandAsync([
                    'journalctl',
                    '-u', 'systemd-suspend.service',
                    '-u', 'systemd-hibernate.service',
                    '-u', 'systemd-hybrid-sleep.service',
                    '-u', 'systemd-suspend-then-hibernate.service',
                    '--output=short-iso',
                    '--no-pager',
                ]),
            ]);

            if (this._destroyed)
                return;

            this._boots = this._parseBoots(bootsOut);
            this._sleepIntervals = this._parseSleep(sleepOut);

            if (this._boots.length > 0) {
                const earliestMs = Math.min(...this._boots.map(b => b.startMs));
                this._minWeekMonday = mondayOfWeek(new Date(earliestMs));
            } else {
                this._minWeekMonday = mondayOfWeek(new Date());
            }

            this._updatePanelLabel();
            this._updateNavButtons();
            this._updateSummaryLabel();
            this._canvas.queue_repaint();
        } catch (e) {
            logError(e, 'Uptime Plot: failed to read journalctl');
            if (!this._destroyed)
                this._summaryLabel.text = 'Failed to read journalctl';
        } finally {
            this._isRefreshing = false;
        }
    }

    _parseBoots(output) {
        const boots = [];
        const re = /^\s*(-?\d+)\s+[0-9a-f]+\s+\w+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s+[+-]\d+\s+\w+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/;
        for (const line of output.split('\n')) {
            const m = line.match(re);
            if (!m)
                continue;
            const idx = Number(m[1]);
            const start = parseJournalDate(m[2]);
            const end = parseJournalDate(m[3]);
            if (!start || !end)
                continue;
            boots.push({
                idx,
                startMs: start.getTime(),
                endMs: end.getTime(),
            });
        }
        return boots;
    }

    _parseSleep(output) {
        const intervals = [];
        let curStart = null;
        for (const line of output.split('\n')) {
            if (line.startsWith('-- Boot')) {
                curStart = null;
                continue;
            }
            const d = parseJournalDate(line);
            if (!d)
                continue;
            if (line.includes('Performing sleep operation')) {
                curStart = d.getTime();
            } else if (line.includes('System returned from sleep operation') && curStart !== null) {
                const endMs = d.getTime();
                if (endMs > curStart)
                    intervals.push([curStart, endMs]);
                curStart = null;
            }
        }
        return intervals;
    }

    _computeDayMaps() {
        const nowMs = Date.now();
        const bootIntervals = this._boots.map(b => [
            b.startMs,
            b.idx === 0 ? Math.max(nowMs, b.endMs) : b.endMs,
        ]);
        const rawByDay = splitIntervalsByDay(bootIntervals);
        const sleepByDay = splitIntervalsByDay(this._sleepIntervals);
        return {rawByDay, sleepByDay};
    }

    _getWeekData() {
        const {rawByDay, sleepByDay} = this._computeDayMaps();
        const days = [];
        for (let i = 0; i < 7; i++) {
            const d = new Date(
                this._selectedWeekMonday.getFullYear(),
                this._selectedWeekMonday.getMonth(),
                this._selectedWeekMonday.getDate() + i
            );
            const key = dateKey(d);
            const totalMs = rawByDay.get(key) ?? 0;
            const sleepMs = Math.min(totalMs, sleepByDay.get(key) ?? 0);
            const awakeMs = Math.max(0, totalMs - sleepMs);
            days.push({
                date: d,
                key,
                label: DAY_NAMES[i],
                awakeMs,
                sleepMs,
                totalMs,
            });
        }
        return days;
    }

    _updatePanelLabel() {
        const {rawByDay, sleepByDay} = this._computeDayMaps();
        const todayKey = dateKey(new Date());
        const totalMs = rawByDay.get(todayKey) ?? 0;
        const sleepMs = Math.min(totalMs, sleepByDay.get(todayKey) ?? 0);
        const awakeMs = Math.max(0, totalMs - sleepMs);
        this._panelLabel.text = formatPanelDuration(awakeMs);
    }

    _shiftWeek(deltaWeeks) {
        const target = new Date(
            this._selectedWeekMonday.getFullYear(),
            this._selectedWeekMonday.getMonth(),
            this._selectedWeekMonday.getDate() + deltaWeeks * 7
        );
        const currentMonday = mondayOfWeek(new Date());
        if (target.getTime() < this._minWeekMonday.getTime() || target.getTime() > currentMonday.getTime())
            return;

        this._selectedWeekMonday = target;
        this._hoverDayIndex = -1;
        this._updateNavButtons();
        this._updateSummaryLabel();
        this._canvas.queue_repaint();
    }

    _updateNavButtons() {
        const currentMonday = mondayOfWeek(new Date());
        this._weekLabel.text = formatWeekRange(this._selectedWeekMonday);
        this._prevBtn.reactive = this._selectedWeekMonday.getTime() > this._minWeekMonday.getTime();
        this._prevBtn.opacity = this._prevBtn.reactive ? 255 : 90;
        this._nextBtn.reactive = this._selectedWeekMonday.getTime() < currentMonday.getTime();
        this._nextBtn.opacity = this._nextBtn.reactive ? 255 : 90;
    }

    _updateSummaryLabel() {
        const days = this._getWeekData();
        if (this._hoverDayIndex >= 0 && this._hoverDayIndex < days.length) {
            const d = days[this._hoverDayIndex];
            const dateStr = `${d.label}, ${MONTH_NAMES[d.date.getMonth()]} ${d.date.getDate()}`;
            if (d.totalMs === 0) {
                this._summaryLabel.text = `${dateStr} · No activity`;
            } else if (d.sleepMs > 0) {
                this._summaryLabel.text =
                    `${dateStr} · Awake ${formatDuration(d.awakeMs)} · Sleep ${formatDuration(d.sleepMs)} · Total ${formatDuration(d.totalMs)}`;
            } else {
                this._summaryLabel.text = `${dateStr} · Awake ${formatDuration(d.awakeMs)}`;
            }
            return;
        }

        let sumAwake = 0;
        let sumSleep = 0;
        for (const d of days) {
            sumAwake += d.awakeMs;
            sumSleep += d.sleepMs;
        }
        const sumTotal = sumAwake + sumSleep;
        if (sumSleep > 0) {
            this._summaryLabel.text =
                `Week · Awake ${formatDuration(sumAwake)} · Sleep ${formatDuration(sumSleep)} · Total ${formatDuration(sumTotal)}`;
        } else {
            this._summaryLabel.text = `Week · Awake ${formatDuration(sumAwake)}`;
        }
    }

    _onCanvasMotion(event) {
        const [stageX, stageY] = event.get_coords();
        const [ok, localX, localY] = this._canvas.transform_stage_point(stageX, stageY);
        if (!ok)
            return Clutter.EVENT_PROPAGATE;

        let found = -1;
        for (let i = 0; i < this._barHitBoxes.length; i++) {
            const box = this._barHitBoxes[i];
            if (localX >= box.x && localX <= box.x + box.w && localY >= box.y && localY <= box.y + box.h) {
                found = i;
                break;
            }
        }

        if (found !== this._hoverDayIndex) {
            this._hoverDayIndex = found;
            this._updateSummaryLabel();
            this._canvas.queue_repaint();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _drawChart(area) {
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();

        // Adapt text and grid colors to active GNOME theme
        const themeNode = area.get_theme_node();
        const fg = themeNode.get_foreground_color();
        const fgR = fg.red / 255;
        const fgG = fg.green / 255;
        const fgB = fg.blue / 255;

        const padLeft = 36;
        const padRight = 10;
        const padTop = 14;
        const padBottom = 26;
        const plotW = Math.max(10, width - padLeft - padRight);
        const plotH = Math.max(10, height - padTop - padBottom);

        const days = this._getWeekData();
        const todayKey = dateKey(new Date());

        const maxHoursRaw = Math.max(...days.map(d => d.totalMs / 3600000), 1);
        let yStep = 2;
        if (maxHoursRaw > 16)
            yStep = 6;
        else if (maxHoursRaw > 8)
            yStep = 4;
        const maxY = Math.min(24, Math.max(4, Math.ceil(maxHoursRaw / yStep) * yStep));

        // Horizontal grid lines & Y-axis labels
        cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
        cr.setFontSize(10.5);

        for (let h = 0; h <= maxY; h += yStep) {
            const y = padTop + plotH * (1 - h / maxY);

            cr.setSourceRGBA(fgR, fgG, fgB, h === 0 ? 0.25 : 0.10);
            cr.setLineWidth(1);
            cr.moveTo(padLeft, Math.round(y) + 0.5);
            cr.lineTo(width - padRight, Math.round(y) + 0.5);
            cr.stroke();

            const label = `${h}h`;
            const ext = cr.textExtents(label);
            cr.setSourceRGBA(fgR, fgG, fgB, 0.65);
            cr.moveTo(padLeft - ext.width - 7, y + ext.height / 2);
            cr.showText(label);
        }

        // Stacked bars
        const slotW = plotW / 7;
        const barW = Math.min(28, slotW * 0.54);
        this._barHitBoxes = [];

        for (let i = 0; i < 7; i++) {
            const d = days[i];
            const slotX = padLeft + i * slotW;
            const barX = slotX + (slotW - barW) / 2;
            const isHover = i === this._hoverDayIndex;
            const isToday = d.key === todayKey;

            this._barHitBoxes.push({
                x: slotX,
                y: padTop,
                w: slotW,
                h: plotH + padBottom,
            });

            // Subtle hover column highlight
            if (isHover) {
                cr.setSourceRGBA(fgR, fgG, fgB, 0.07);
                cr.rectangle(slotX + 2, padTop, slotW - 4, plotH);
                cr.fill();
            }

            const awakeH = (d.awakeMs / 3600000 / maxY) * plotH;
            const sleepH = (d.sleepMs / 3600000 / maxY) * plotH;
            const baseY = padTop + plotH;

            const alpha = isHover ? 1.0 : 0.90;

            if (awakeH > 0.5) {
                cr.setSourceRGBA(COLOR_AWAKE[0], COLOR_AWAKE[1], COLOR_AWAKE[2], alpha);
                if (sleepH > 0.5) {
                    cr.rectangle(barX, baseY - awakeH, barW, awakeH);
                    cr.fill();
                } else {
                    drawRoundedTopRect(cr, barX, baseY - awakeH, barW, awakeH, 4);
                }
            }

            if (sleepH > 0.5) {
                cr.setSourceRGBA(COLOR_SLEEP[0], COLOR_SLEEP[1], COLOR_SLEEP[2], alpha);
                drawRoundedTopRect(cr, barX, baseY - awakeH - sleepH, barW, sleepH, 4);
            }

            // X-axis day label
            cr.selectFontFace(
                'Sans',
                Cairo.FontSlant.NORMAL,
                isToday || isHover ? Cairo.FontWeight.BOLD : Cairo.FontWeight.NORMAL
            );
            cr.setFontSize(11);
            const ext = cr.textExtents(d.label);
            cr.setSourceRGBA(fgR, fgG, fgB, isToday || isHover ? 1.0 : 0.72);
            cr.moveTo(slotX + (slotW - ext.width) / 2, height - 7);
            cr.showText(d.label);
        }

        cr.$dispose();
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = null;
        }
        super.destroy();
    }
});

export default class UptimePlotExtension extends Extension {
    enable() {
        this._indicator = new UptimePlotIndicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
