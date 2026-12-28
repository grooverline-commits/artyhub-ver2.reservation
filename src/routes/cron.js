const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const reminders = require('../reminders');
const { isValidDateString } = require('../availability');

const router = express.Router();

function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractCronSecret(req) {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.headers['x-cron-secret']) {
    return String(req.headers['x-cron-secret']).trim();
  }
  if (req.query && req.query.secret) {
    return String(req.query.secret).trim();
  }
  return '';
}

async function handleReminderCron(req, res, next) {
  try {
    if (!config.cronSecret) {
      return res.status(503).json({ error: 'CRON_SECRET が設定されていません。' });
    }

    const provided = extractCronSecret(req);
    if (!provided || !safeEqualString(provided, config.cronSecret)) {
      return res.status(401).json({ error: '認証に失敗しました。' });
    }

    const rawDate = (req.body && req.body.targetDate) || (req.query && req.query.date);
    let targetDate;
    if (rawDate !== undefined && rawDate !== '') {
      if (!isValidDateString(String(rawDate))) {
        return res.status(400).json({ error: 'targetDate は YYYY-MM-DD 形式で指定してください。' });
      }
      targetDate = String(rawDate);
    }

    const result = await reminders.runTomorrowReminders(
      targetDate ? { targetDate } : undefined
    );
    return res.json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
}

router.get('/reminders', handleReminderCron);
router.post('/reminders', handleReminderCron);

module.exports = router;
