/**
 * Gmail Organizer — Google Apps Script
 *
 * What it does
 *   - Labels + archives noisy "Notifications", "Social", "Forums", and "Promotions" mail
 *   - Sends suspected spam (that slipped past Gmail's filter) to Spam
 *   - Leaves anything it can't confidently categorize in your Inbox
 *
 * One-time setup
 *   1. Open https://script.google.com → "New project"
 *   2. Replace the contents of Code.gs with this file
 *   3. Toggle DRY_RUN = true below, save, then run `processInbox` once. Approve the
 *      OAuth prompt. Open "Executions" (left sidebar) and read the log to see what
 *      it WOULD have done. Tweak the rule lists at the top of this file if needed.
 *   4. Set DRY_RUN = false. Run `setupLabels` once. Run `installTriggers` once.
 *      It will now run every hour automatically.
 *
 * Useful entry points (run from the Apps Script editor's "Run" menu)
 *   setupLabels()      create the Auto/* labels
 *   installTriggers()  schedule hourly processing + nightly spam cleanup
 *   removeTriggers()   stop scheduled runs
 *   processInbox()     classify the next batch of inbox mail
 *   cleanupSpam()      permanently delete Spam older than 7 days
 *   dryRun()           preview classification of recent inbox without changes
 *   startDeepClean()   one-shot backfill: every 5 min, chew through the inbox
 *                      backlog until empty, then auto-disable. Phone-friendly.
 *   stopDeepClean()    abort an in-progress backfill
 */

// Flip to true to log decisions without changing any mail.
const DRY_RUN = false;

// How many threads to process per run. Apps Script execution caps at 6 minutes,
// so keep this modest. The hourly trigger means new mail is caught quickly.
const BATCH_SIZE = 200;

const LABELS = {
  promo: 'Auto/Promotions',
  notifications: 'Auto/Notifications',
  social: 'Auto/Social',
  forums: 'Auto/Forums',
  processed: 'Auto/Processed',
};

// ---- Spam-past-Gmail-filter heuristics -----------------------------------
// Conservative on purpose. Add patterns you see slipping through; remove any
// that hit legitimate mail you receive.
const SPAM_SUBJECT_REGEX = [
  /\bclaim (your|now)\b/i,
  /\b(you'?ve|you have) won\b/i,
  /\bcongratulations[!,\s]+you\b/i,
  /\bact (now|fast)\b/i,
  /\bfinal notice\b/i,
  /\b(viagra|cialis)\b/i,
  /\b(crypto|bitcoin)\s+(giveaway|airdrop|investment)\b/i,
  /\bnigerian prince\b/i,
  /\bverify your account\b.*\b(suspend|locked|24 hours)\b/i,
];

const SPAM_FROM_REGEX = [
  // Cheap throwaway TLDs commonly used by spammers
  /@[^>\s]+\.(top|xyz|click|loan|win|review|gq|ml|tk|cf|ga|work|country|stream)\b/i,
];

// ---- Bucket routing by sender domain -------------------------------------
const NOTIFICATION_DOMAINS = [
  'github.com', 'noreply.github.com',
  'gitlab.com', 'bitbucket.org',
  'slack.com',
  'atlassian.com', 'atlassian.net',
  'asana.com', 'trello.com', 'notion.so', 'notion.com', 'linear.app',
  'figma.com', 'zoom.us', 'docusign.net',
  'pagerduty.com', 'datadoghq.com', 'sentry.io',
  'amazonaws.com', 'cloud.google.com',
];

const SOCIAL_DOMAINS = [
  'linkedin.com',
  'facebookmail.com', 'facebook.com',
  'twitter.com', 'x.com',
  'instagram.com', 'pinterest.com',
  'reddit.com', 'redditmail.com',
  'meetup.com', 'discord.com',
  'youtube.com', 'tiktok.com',
];

const FORUM_DOMAINS = [
  'discoursemail.com',
  'groups.google.com',
  'stackoverflow.email', 'stackexchange.com',
  'substack.com', 'medium.com',
];

// ---- Promo detection -----------------------------------------------------
const PROMO_SUBJECT_KEYWORDS = [
  '% off', 'limited time', 'sale ends', 'flash sale',
  'free shipping', 'exclusive offer', 'promo code', 'coupon',
  'newsletter', 'deal of the', 'last chance', 'just for you',
  "don't miss", 'save up to', 'new arrival',
];

// Header substrings that strongly indicate bulk mail (case-insensitive substring match)
const PROMO_HEADER_HINTS = [
  'list-unsubscribe:',
  'precedence: bulk',
  'feedback-id:',
  'x-mailer: mailchimp',
  'x-campaign',
  'x-mc-user',
  'x-sg-eid',
];

// =========================================================================

function setupLabels() {
  Object.values(LABELS).forEach(name => {
    if (!GmailApp.getUserLabelByName(name)) {
      GmailApp.createLabel(name);
      Logger.log('Created label: ' + name);
    }
  });
}

function installTriggers() {
  removeTriggers();
  ScriptApp.newTrigger('processInbox').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('cleanupSpam').timeBased().everyDays(1).atHour(3).create();
  Logger.log('Triggers installed: hourly processInbox, nightly cleanupSpam at 3am.');
}

function removeTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
}

function processInbox() {
  setupLabels();
  const processedLabel = GmailApp.getUserLabelByName(LABELS.processed);
  const query = 'in:inbox -label:"' + LABELS.processed + '"';
  const threads = GmailApp.search(query, 0, BATCH_SIZE);

  const counts = { promo: 0, notifications: 0, social: 0, forums: 0, quarantine: 0, untouched: 0 };

  threads.forEach(thread => {
    const cat = classifyThread(thread);
    if (DRY_RUN) {
      const subj = thread.getFirstMessageSubject();
      const from = thread.getMessages()[0].getFrom();
      Logger.log('[DRY] ' + (cat || 'KEEP') + ' :: ' + from + ' :: ' + subj);
      counts[cat || 'untouched']++;
      return;
    }
    if (cat === 'quarantine') {
      thread.moveToSpam();
      counts.quarantine++;
      return;
    }
    if (cat) {
      thread.addLabel(GmailApp.getUserLabelByName(LABELS[cat]));
      thread.moveToArchive();
      counts[cat]++;
    } else {
      counts.untouched++;
    }
    thread.addLabel(processedLabel);
  });

  Logger.log('processInbox: ' + JSON.stringify(counts) + ' (scanned ' + threads.length + ')');
}

function classifyThread(thread) {
  const msg = thread.getMessages()[0];
  const from = (msg.getFrom() || '').toLowerCase();
  const subject = msg.getSubject() || '';

  for (const r of SPAM_SUBJECT_REGEX) if (r.test(subject)) return 'quarantine';
  for (const r of SPAM_FROM_REGEX) if (r.test(from)) return 'quarantine';

  const domain = extractDomain(from);
  if (matchesDomain(domain, NOTIFICATION_DOMAINS)) return 'notifications';
  if (matchesDomain(domain, SOCIAL_DOMAINS)) return 'social';
  if (matchesDomain(domain, FORUM_DOMAINS)) return 'forums';

  const subjLower = subject.toLowerCase();
  if (PROMO_SUBJECT_KEYWORDS.some(k => subjLower.includes(k))) return 'promo';

  // Headers live in the raw source; only fetch when we still need to decide.
  const raw = (msg.getRawContent() || '').toLowerCase();
  const headerSlice = raw.slice(0, 4000);
  if (PROMO_HEADER_HINTS.some(h => headerSlice.includes(h))) return 'promo';

  return null;
}

function extractDomain(from) {
  const m = from.match(/<([^>]+)>/);
  const addr = (m ? m[1] : from).trim();
  const at = addr.lastIndexOf('@');
  return at >= 0 ? addr.slice(at + 1).replace(/[>\s]/g, '') : '';
}

function matchesDomain(domain, list) {
  if (!domain) return false;
  return list.some(d => domain === d || domain.endsWith('.' + d));
}

function cleanupSpam() {
  const threads = GmailApp.search('in:spam older_than:7d', 0, BATCH_SIZE);
  if (DRY_RUN) {
    Logger.log('[DRY] would delete ' + threads.length + ' spam threads older than 7d');
    return;
  }
  threads.forEach(t => t.moveToTrash());
  Logger.log('cleanupSpam: trashed ' + threads.length + ' spam threads >7d');
}

function dryRun() {
  const original = DRY_RUN;
  // Force log-only behavior for this preview regardless of the global flag.
  const threads = GmailApp.search('in:inbox', 0, 50);
  threads.forEach(t => {
    const cat = classifyThread(t) || 'KEEP';
    Logger.log(cat + ' :: ' + t.getMessages()[0].getFrom() + ' :: ' + t.getFirstMessageSubject());
  });
  Logger.log('dryRun complete (' + threads.length + ' threads, DRY_RUN const=' + original + ')');
}

// ---- Deep-clean backfill --------------------------------------------------
// Schedules itself to run every 5 minutes, processing one batch per run.
// Stops automatically when the inbox has no more unprocessed threads.
// Designed so the entire backfill can be kicked off from a phone — once
// startDeepClean() is invoked from the Apps Script editor, no further user
// action is needed.

const DEEP_CLEAN_TRIGGER_FN = 'deepClean';
const DEEP_CLEAN_BATCH = 300;

function startDeepClean() {
  setupLabels();
  stopDeepClean();
  ScriptApp.newTrigger(DEEP_CLEAN_TRIGGER_FN).timeBased().everyMinutes(5).create();
  PropertiesService.getScriptProperties().setProperty(
    'deepCleanStartedAt', new Date().toISOString()
  );
  Logger.log('Deep clean started. Will run every 5 min until the inbox backlog is processed.');
  // Run the first batch immediately rather than waiting 5 min.
  deepClean();
}

function stopDeepClean() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === DEEP_CLEAN_TRIGGER_FN) {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  PropertiesService.getScriptProperties().deleteProperty('deepCleanStartedAt');
  if (removed) Logger.log('Deep clean stopped (' + removed + ' trigger(s) removed).');
}

function deepClean() {
  const processedLabel = GmailApp.getUserLabelByName(LABELS.processed);
  if (!processedLabel) {
    setupLabels();
    return;
  }
  const query = 'in:inbox -label:"' + LABELS.processed + '"';
  const threads = GmailApp.search(query, 0, DEEP_CLEAN_BATCH);

  if (threads.length === 0) {
    const startedAt = PropertiesService.getScriptProperties().getProperty('deepCleanStartedAt');
    Logger.log('Deep clean complete. No more unprocessed inbox threads.'
      + (startedAt ? ' (started ' + startedAt + ')' : ''));
    stopDeepClean();
    return;
  }

  const counts = { promo: 0, notifications: 0, social: 0, forums: 0, quarantine: 0, untouched: 0 };
  threads.forEach(thread => {
    const cat = classifyThread(thread);
    if (DRY_RUN) {
      Logger.log('[DRY] ' + (cat || 'KEEP') + ' :: '
        + thread.getMessages()[0].getFrom() + ' :: ' + thread.getFirstMessageSubject());
      counts[cat || 'untouched']++;
      return;
    }
    if (cat === 'quarantine') {
      thread.moveToSpam();
      counts.quarantine++;
      return;
    }
    if (cat) {
      thread.addLabel(GmailApp.getUserLabelByName(LABELS[cat]));
      thread.moveToArchive();
      counts[cat]++;
    } else {
      counts.untouched++;
    }
    thread.addLabel(processedLabel);
  });

  Logger.log('deepClean batch: ' + JSON.stringify(counts) + ' (this run: ' + threads.length + ')');
}
