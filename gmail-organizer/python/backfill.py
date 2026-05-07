#!/usr/bin/env python3
"""Gmail one-shot backfill.

Applies the same classification rules as ../Code.gs, but via the Gmail API so
it can chew through huge mailboxes without Apps Script's 6-minute execution
cap. Useful for the "I have 80k unread emails" cleanup. After this finishes,
the Apps Script handles the steady state hourly.

Setup
  1. Create a Google Cloud project and enable the Gmail API:
     https://console.cloud.google.com/apis/library/gmail.googleapis.com
  2. APIs & Services -> Credentials -> Create OAuth client ID -> Desktop app
     Download the JSON, save it as `credentials.json` next to this script.
  3. pip install -r requirements.txt
  4. python backfill.py                              # dry-run preview
     python backfill.py --query "in:inbox older_than:1y"
     python backfill.py --apply                      # actually apply

Defaults to DRY-RUN. You must pass --apply to make changes.

Rules below MUST stay in sync with ../Code.gs. Edit both, or copy-paste.
"""

import argparse
import re
import sys
import time
from collections import defaultdict
from pathlib import Path

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError

SCOPES = ["https://www.googleapis.com/auth/gmail.modify"]

HERE = Path(__file__).parent
TOKEN_FILE = HERE / "token.json"
CRED_FILE = HERE / "credentials.json"

# ---- Rules: keep in sync with ../Code.gs ---------------------------------

LABELS = {
    "promo": "Auto/Promotions",
    "notifications": "Auto/Notifications",
    "social": "Auto/Social",
    "forums": "Auto/Forums",
    "processed": "Auto/Processed",
}

SPAM_SUBJECT_REGEX = [
    re.compile(r"\bclaim (your|now)\b", re.I),
    re.compile(r"\b(you'?ve|you have) won\b", re.I),
    re.compile(r"\bcongratulations[!,\s]+you\b", re.I),
    re.compile(r"\bact (now|fast)\b", re.I),
    re.compile(r"\bfinal notice\b", re.I),
    re.compile(r"\b(viagra|cialis)\b", re.I),
    re.compile(r"\b(crypto|bitcoin)\s+(giveaway|airdrop|investment)\b", re.I),
    re.compile(r"\bnigerian prince\b", re.I),
    re.compile(r"\bverify your account\b.*\b(suspend|locked|24 hours)\b", re.I),
]

SPAM_FROM_REGEX = [
    re.compile(
        r"@[^>\s]+\.(top|xyz|click|loan|win|review|gq|ml|tk|cf|ga|work|country|stream)\b",
        re.I,
    ),
]

NOTIFICATION_DOMAINS = {
    "github.com", "noreply.github.com",
    "gitlab.com", "bitbucket.org",
    "slack.com",
    "atlassian.com", "atlassian.net",
    "asana.com", "trello.com", "notion.so", "notion.com", "linear.app",
    "figma.com", "zoom.us", "docusign.net",
    "pagerduty.com", "datadoghq.com", "sentry.io",
    "amazonaws.com", "cloud.google.com",
}

SOCIAL_DOMAINS = {
    "linkedin.com",
    "facebookmail.com", "facebook.com",
    "twitter.com", "x.com",
    "instagram.com", "pinterest.com",
    "reddit.com", "redditmail.com",
    "meetup.com", "discord.com",
    "youtube.com", "tiktok.com",
}

FORUM_DOMAINS = {
    "discoursemail.com",
    "groups.google.com",
    "stackoverflow.email", "stackexchange.com",
    "substack.com", "medium.com",
}

PROMO_SUBJECT_KEYWORDS = [
    "% off", "limited time", "sale ends", "flash sale",
    "free shipping", "exclusive offer", "promo code", "coupon",
    "newsletter", "deal of the", "last chance", "just for you",
    "don't miss", "save up to", "new arrival",
]

# Header names (lower-case) whose mere presence indicates bulk mail
PROMO_HEADER_NAMES = {
    "list-unsubscribe",
    "feedback-id",
    "x-mailer",
    "x-campaign-id",
    "x-mc-user",
    "x-sg-eid",
}

METADATA_HEADERS = [
    "From", "Subject",
    "List-Unsubscribe", "Precedence", "Feedback-ID",
    "X-Mailer", "X-Campaign-ID", "X-MC-User", "X-SG-EID",
]

# --------------------------------------------------------------------------


def authenticate():
    creds = None
    if TOKEN_FILE.exists():
        creds = Credentials.from_authorized_user_file(str(TOKEN_FILE), SCOPES)
    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(Request())
        else:
            if not CRED_FILE.exists():
                sys.exit(f"Missing {CRED_FILE}. See setup instructions in this file.")
            flow = InstalledAppFlow.from_client_secrets_file(str(CRED_FILE), SCOPES)
            creds = flow.run_local_server(port=0)
        TOKEN_FILE.write_text(creds.to_json())
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def ensure_labels(service):
    existing = service.users().labels().list(userId="me").execute().get("labels", [])
    by_name = {lbl["name"]: lbl["id"] for lbl in existing}
    out = {}
    for key, name in LABELS.items():
        if name in by_name:
            out[key] = by_name[name]
            continue
        body = {
            "name": name,
            "labelListVisibility": "labelShow",
            "messageListVisibility": "show",
        }
        created = service.users().labels().create(userId="me", body=body).execute()
        out[key] = created["id"]
        print(f"Created label {name}")
    return out


def extract_domain(from_header: str) -> str:
    s = from_header.lower()
    m = re.search(r"<([^>]+)>", s)
    addr = (m.group(1) if m else s).strip()
    at = addr.rfind("@")
    return addr[at + 1 :].strip(" >") if at >= 0 else ""


def matches_domain(domain: str, domains) -> bool:
    if not domain:
        return False
    return any(domain == d or domain.endswith("." + d) for d in domains)


def classify(headers: dict) -> str | None:
    # `headers` keys are lower-case; values are original-case strings.
    subject = headers.get("subject", "")
    from_h = headers.get("from", "")

    for r in SPAM_SUBJECT_REGEX:
        if r.search(subject):
            return "quarantine"
    for r in SPAM_FROM_REGEX:
        if r.search(from_h):
            return "quarantine"

    domain = extract_domain(from_h)
    if matches_domain(domain, NOTIFICATION_DOMAINS):
        return "notifications"
    if matches_domain(domain, SOCIAL_DOMAINS):
        return "social"
    if matches_domain(domain, FORUM_DOMAINS):
        return "forums"

    subj_lower = subject.lower()
    if any(k in subj_lower for k in PROMO_SUBJECT_KEYWORDS):
        return "promo"

    if any(h in headers for h in PROMO_HEADER_NAMES):
        return "promo"

    if headers.get("precedence", "").lower() == "bulk":
        return "promo"

    return None


def iter_threads(service, query: str, limit: int):
    fetched = 0
    page_token = None
    while True:
        page_size = 500 if not limit else min(500, limit - fetched)
        if page_size <= 0:
            return
        resp = (
            service.users()
            .threads()
            .list(userId="me", q=query, pageToken=page_token, maxResults=page_size)
            .execute()
        )
        for t in resp.get("threads", []):
            yield t["id"]
            fetched += 1
            if limit and fetched >= limit:
                return
        page_token = resp.get("nextPageToken")
        if not page_token:
            return


def fetch_first_message_headers(service, thread_id: str) -> dict:
    thread = (
        service.users()
        .threads()
        .get(
            userId="me",
            id=thread_id,
            format="metadata",
            metadataHeaders=METADATA_HEADERS,
        )
        .execute()
    )
    msgs = thread.get("messages", [])
    if not msgs:
        return {}
    return {
        h["name"].lower(): h["value"]
        for h in msgs[0].get("payload", {}).get("headers", [])
    }


def modify_thread(service, thread_id, add_ids, remove_ids, max_retries=5):
    body = {"addLabelIds": add_ids, "removeLabelIds": remove_ids}
    for attempt in range(max_retries):
        try:
            service.users().threads().modify(
                userId="me", id=thread_id, body=body
            ).execute()
            return
        except HttpError as e:
            status = getattr(e, "status_code", None) or getattr(e.resp, "status", None)
            if status in (429, 500, 503):
                wait = 2**attempt
                time.sleep(wait)
                continue
            raise


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--query", default="in:inbox", help="Gmail search query (default: in:inbox)"
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=0,
        help="Max threads to process (0 = unlimited)",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Actually apply changes (default: dry-run)",
    )
    parser.add_argument(
        "--include-processed",
        action="store_true",
        help="Don't skip threads already labeled Auto/Processed",
    )
    args = parser.parse_args()

    dry_run = not args.apply
    service = authenticate()
    label_ids = ensure_labels(service)

    query = args.query
    if not args.include_processed:
        query += f' -label:"{LABELS["processed"]}"'
    print(f"Query : {query}")
    print(f"Mode  : {'DRY-RUN (no changes)' if dry_run else 'APPLY'}")

    counts = defaultdict(int)
    start = time.time()
    seen = 0
    for tid in iter_threads(service, query, args.limit or 0):
        seen += 1
        try:
            headers = fetch_first_message_headers(service, tid)
        except HttpError as e:
            print(f"  ! fetch {tid}: {e}", file=sys.stderr)
            continue

        cat = classify(headers)
        counts[cat or "untouched"] += 1

        if dry_run:
            if seen <= 50 or seen % 200 == 0:
                tag = cat or "KEEP"
                print(
                    f"  [dry] {tag:>13s} | "
                    f"{headers.get('from', '?')[:50]:50s} | "
                    f"{headers.get('subject', '')[:80]}"
                )
            continue

        processed_id = label_ids["processed"]
        if cat == "quarantine":
            modify_thread(service, tid, ["SPAM", processed_id], ["INBOX"])
        elif cat:
            modify_thread(
                service, tid, [label_ids[cat], processed_id], ["INBOX"]
            )
        else:
            modify_thread(service, tid, [processed_id], [])

        if seen % 200 == 0:
            elapsed = time.time() - start
            rate = seen / elapsed if elapsed else 0
            print(f"  ... {seen} processed in {elapsed:.0f}s ({rate:.1f}/s)")

    elapsed = time.time() - start
    print()
    print("Summary:")
    for k, v in sorted(counts.items(), key=lambda x: -x[1]):
        print(f"  {k:14s} {v}")
    print(f"Total scanned: {seen} in {elapsed:.1f}s")
    if dry_run:
        print()
        print("This was a dry run. Re-run with --apply to actually make changes.")


if __name__ == "__main__":
    main()
