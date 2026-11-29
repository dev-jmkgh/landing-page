import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { SERVER_ALERT_EMAIL } from '../config/constants';
import { describeError, logger } from '../utils/logger';
import { sendMail } from './mailer';

/**
 * The free-disk-space alarm.
 *
 * WHY. In November 2026 the production server's disk (6.7 GB) filled up over a few weeks:
 * npm's and Next's build caches grew with every deploy, beside MySQL's binary logs and the
 * system journal. MySQL stopped writing, the API's requests hung, and the site and both
 * phone apps were down for hours before anyone knew why. Nothing had said the disk was
 * filling.
 *
 * Every 15 minutes this checks the filesystem the API runs from and, when free space runs
 * low, emails the developer who runs the server (`SERVER_ALERT_EMAIL`, config/constants.ts —
 * not ADMIN_EMAILS: this is about the machine, not the business) with what to run — at the
 * first low reading, again when it gets worse, and at most once a day while it stays low. Every reading below the line is also a
 * warning in the log. It never throws and its timers never keep the process alive.
 *
 *   low       less than 2 GB free, or less than 20% of the disk
 *   critical  less than 750 MB free, or less than 8% — days from an outage at most
 */

const CHECK_EVERY_MS = 15 * 60_000;
const FIRST_CHECK_MS = 60_000;
const REPEAT_EVERY_MS = 24 * 60 * 60_000;

const GB = 1024 ** 3;
const LOW = { bytes: 2 * GB, share: 0.2 };
const CRITICAL = { bytes: 0.75 * GB, share: 0.08 };

export type DiskLevel = 'ok' | 'low' | 'critical';

export type DiskReading = { path: string; totalBytes: number; freeBytes: number; level: DiskLevel };

export async function readDisk(path: string = process.cwd()): Promise<DiskReading> {
  const stats = await statfs(path);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  // What an unprivileged process may still write: `bavail`, not `bfree`.
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const share = totalBytes > 0 ? freeBytes / totalBytes : 1;
  const level: DiskLevel =
    freeBytes < CRITICAL.bytes || share < CRITICAL.share
      ? 'critical'
      : freeBytes < LOW.bytes || share < LOW.share
        ? 'low'
        : 'ok';
  return { path, totalBytes, freeBytes, level };
}

const size = (bytes: number) => (bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

const RUN_THIS = [
  'df -h /',
  'sudo journalctl --vacuum-size=200M',
  'sudo apt-get clean',
  'sudo -u jmk -H npm cache clean --force',
  'sudo rm -rf /var/www/jmkglobalholdings/frontend/.next/cache',
  'sudo mysql -e "PURGE BINARY LOGS BEFORE NOW() - INTERVAL 2 DAY;"',
  'sudo du -xh --max-depth=2 / 2>/dev/null | sort -h | tail -20',
];

function message(reading: DiskReading) {
  const used = Math.round((1 - reading.freeBytes / reading.totalBytes) * 100);
  const host = os.hostname();
  const subject =
    reading.level === 'critical'
      ? `URGENT: the JMK server is almost out of disk space (${size(reading.freeBytes)} free)`
      : `The JMK server is running low on disk space (${size(reading.freeBytes)} free)`;
  const lead =
    reading.level === 'critical'
      ? 'When the disk is full, MySQL stops writing and the website and both apps stop working. Free space now.'
      : 'When the disk is full, MySQL stops writing and the website and both apps stop working. Free some space soon.';
  const facts = `${size(reading.freeBytes)} free of ${size(reading.totalBytes)} (${used}% used) on ${host}.`;
  const text = [
    lead,
    '',
    facts,
    '',
    'On the server, run (safe — caches and old logs only):',
    ...RUN_THIS.map((line) => `  ${line}`),
    '',
    'If this keeps happening, grow the server’s disk (EBS volume) in the AWS console.',
  ].join('\n');
  const html = `<p>${lead}</p><p><strong>${facts}</strong></p>
<p>On the server, run (safe — caches and old logs only):</p>
<pre>${RUN_THIS.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>
<p>If this keeps happening, grow the server’s disk (EBS volume) in the AWS console.</p>`;
  return { subject, text, html };
}

export type DiskWatch = { stop: () => void };

/** Starts the alarm. Only from `server.ts`, never in `createApp`, so tests get no timers. */
export function startDiskWatch(path: string = process.cwd()): DiskWatch {
  let lastLevel: DiskLevel = 'ok';
  let lastEmailAt = 0;
  let running = false;

  const check = async () => {
    if (running) return;
    running = true;
    try {
      const reading = await readDisk(path);
      if (reading.level === 'ok') {
        if (lastLevel !== 'ok') logger.info('Disk space is back to normal', { free: size(reading.freeBytes) });
        lastLevel = 'ok';
        return;
      }
      logger.warn('Disk space is low', {
        level: reading.level,
        free: size(reading.freeBytes),
        total: size(reading.totalBytes),
      });
      const worse = lastLevel === 'ok' || (lastLevel === 'low' && reading.level === 'critical');
      if (worse || Date.now() - lastEmailAt >= REPEAT_EVERY_MS) {
        const mail = message(reading);
        const result = await sendMail({ ...mail, to: SERVER_ALERT_EMAIL, type: 'disk-space' });
        if (result !== 'failed') lastEmailAt = Date.now();
      }
      lastLevel = reading.level;
    } catch (error) {
      logger.warn('Could not check free disk space', describeError(error));
    } finally {
      running = false;
    }
  };

  const first = setTimeout(() => void check(), FIRST_CHECK_MS);
  const interval = setInterval(() => void check(), CHECK_EVERY_MS);
  first.unref();
  interval.unref();
  logger.info('Disk space watch', { on: true, path });

  return {
    stop: () => {
      clearTimeout(first);
      clearInterval(interval);
    },
  };
}

/** For the boot log: the reading now, or null if it cannot be taken. */
export async function diskSummary(): Promise<{ level: DiskLevel; freeMb: number } | null> {
  try {
    const reading = await readDisk();
    return { level: reading.level, freeMb: Math.round(reading.freeBytes / 1024 ** 2) };
  } catch {
    return null;
  }
}
