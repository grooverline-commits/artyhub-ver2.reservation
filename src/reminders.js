const config = require('./config');
const db = require('./db');
const mailer = require('./mailer');
const { getTodayJST, isValidDateString } = require('./availability');

let isRunning = false;
let lastAutoCheckedTargetDate = null;
let schedulerTimer = null;

/**
 * 日本時間 (Asia/Tokyo) の翌日を YYYY-MM-DD 形式で返す
 */
function getTomorrowJST(baseDateStr = getTodayJST()) {
  const [y, m, d] = baseDateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  const ty = dt.getUTCFullYear();
  const tm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const td = String(dt.getUTCDate()).padStart(2, '0');
  return `${ty}-${tm}-${td}`;
}

/**
 * 日本時間 (Asia/Tokyo) の現在時刻（0〜23）を返す
 */
function getCurrentJstHour() {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tokyo',
    hour: '2-digit',
    hour12: false,
  });
  const h = Number(formatter.format(new Date()));
  return h === 24 ? 0 : h;
}

/**
 * 対象日の確定予約におけるリマインド送信状況サマリーを返す
 */
async function getTomorrowReminderSummary({ targetDate = getTomorrowJST() } = {}) {
  const date = isValidDateString(targetDate) ? targetDate : getTomorrowJST();
  const reservations = await db.listReservations({
    fromDate: date,
    toDate: date,
    status: '確定',
  });

  let pendingWithEmail = 0;
  let alreadySent = 0;
  let noEmail = 0;

  for (const r of reservations) {
    if (r.reminder_sent_at) {
      alreadySent += 1;
    } else if (!String(r.customer_email || '').trim()) {
      noEmail += 1;
    } else {
      pendingWithEmail += 1;
    }
  }

  return {
    targetDate: date,
    totalConfirmed: reservations.length,
    pendingWithEmail,
    alreadySent,
    noEmail,
  };
}

/**
 * 対象日の未送信「確定」予約すべてへ前日リマインドメールを送信する
 */
async function runTomorrowReminders({ targetDate = getTomorrowJST() } = {}) {
  const date = isValidDateString(targetDate) ? targetDate : getTomorrowJST();

  if (isRunning) {
    return {
      targetDate: date,
      skippedAlreadyRunning: true,
      totalCandidates: 0,
      sentCount: 0,
      skippedNoEmailCount: 0,
      skippedMailNotConfiguredCount: 0,
      failedCount: 0,
      details: [],
    };
  }

  isRunning = true;
  try {
    const [candidates, contents] = await Promise.all([
      db.listPendingReminders(date),
      db.listContents({ activeOnly: false }),
    ]);
    const contentMap = new Map(contents.map((c) => [c.id, c]));

    let sentCount = 0;
    let skippedNoEmailCount = 0;
    let skippedMailNotConfiguredCount = 0;
    let failedCount = 0;
    const details = [];

    for (const r of candidates) {
      const email = String(r.customer_email || '').trim();
      if (!email) {
        skippedNoEmailCount += 1;
        details.push({ id: r.id, customer_name: r.customer_name, status: 'skipped_no_email' });
        continue;
      }

      const content = r.content_id ? contentMap.get(r.content_id) || null : null;
      const mailResult = await mailer.sendCustomerReminderEmail(r, content);

      if (mailResult && mailResult.sent === true) {
        await db.markReminderSent(r.id);
        sentCount += 1;
        details.push({ id: r.id, customer_name: r.customer_name, status: 'sent' });
      } else if (mailResult && mailResult.skipped === true) {
        skippedMailNotConfiguredCount += 1;
        details.push({
          id: r.id,
          customer_name: r.customer_name,
          status: 'skipped_mail_not_configured',
        });
      } else {
        failedCount += 1;
        details.push({
          id: r.id,
          customer_name: r.customer_name,
          status: 'failed',
          error: mailResult?.error || 'メール送信に失敗しました',
        });
      }
    }

    console.log(
      `[REMINDER RUN] targetDate=${date} candidates=${candidates.length} sent=${sentCount} noEmail=${skippedNoEmailCount} mailSkipped=${skippedMailNotConfiguredCount} failed=${failedCount}`
    );

    return {
      targetDate: date,
      totalCandidates: candidates.length,
      sentCount,
      skippedNoEmailCount,
      skippedMailNotConfiguredCount,
      failedCount,
      details,
    };
  } finally {
    isRunning = false;
  }
}

/**
 * 指定された1件の予約へ前日リマインドメールを手動送信する
 */
async function sendSingleReminder(reservationId) {
  const reservation = await db.getReservationById(reservationId);
  if (!reservation) {
    const err = new Error('対象の予約が見つかりません。');
    err.status = 404;
    throw err;
  }
  if (reservation.status !== '確定') {
    const err = new Error('リマインドメールは「確定」ステータスの予約にのみ送信できます。');
    err.status = 400;
    throw err;
  }
  if (!String(reservation.customer_email || '').trim()) {
    const err = new Error('この予約にはメールアドレスが登録されていないため送信できません。');
    err.status = 400;
    throw err;
  }

  const content = reservation.content_id ? await db.getContentById(reservation.content_id) : null;
  const mailResult = await mailer.sendCustomerReminderEmail(reservation, content);

  let updatedReservation = reservation;
  if (mailResult && mailResult.sent === true) {
    const marked = await db.markReminderSent(reservation.id);
    if (marked) updatedReservation = marked;
  }

  return {
    reservation: {
      ...updatedReservation,
      content_title: content ? content.title : updatedReservation.content_title || '（削除済み商材）',
    },
    mail: mailResult,
  };
}

/**
 * サーバー稼働中の補助スケジューラ（15分ごとにチェックし、JST設定時刻以降に翌日分を自動送信）
 * ※ Render無料プランはスリープするため、主系は GitHub Actions 等の外部Cronを使用
 */
function startInProcessReminderScheduler() {
  if (schedulerTimer) return;

  const CHECK_INTERVAL_MS = 15 * 60 * 1000;
  const tick = async () => {
    try {
      const hour = getCurrentJstHour();
      if (hour < config.reminderHourJst) return;

      const targetDate = getTomorrowJST();
      if (lastAutoCheckedTargetDate === targetDate) return;

      lastAutoCheckedTargetDate = targetDate;
      const result = await runTomorrowReminders({ targetDate });
      // メール未設定または送信失敗があった場合は次回tickで再試行できるようリセット
      if (result.skippedMailNotConfiguredCount > 0 || result.failedCount > 0) {
        lastAutoCheckedTargetDate = null;
      }
    } catch (err) {
      lastAutoCheckedTargetDate = null;
      console.error('[REMINDER SCHEDULER ERROR]', err.message);
    }
  };

  schedulerTimer = setInterval(tick, CHECK_INTERVAL_MS);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
  console.log(
    ` リマインド : 補助スケジューラ起動（毎日 ${config.reminderHourJst}:00 JST以降に翌日確定予約を送信）`
  );
}

module.exports = {
  getTomorrowJST,
  getCurrentJstHour,
  getTomorrowReminderSummary,
  runTomorrowReminders,
  sendSingleReminder,
  startInProcessReminderScheduler,
};
