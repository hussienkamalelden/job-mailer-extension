# Job Mailer

**Send your CV to many companies from Gmail, as a separate email to each address.**

Job Mailer is a Chrome extension for job seekers. Paste a list of HR emails, and it prepares a separate Gmail message for each company with your subject and message, and your CV or other files attached if you want. You can send them automatically, with a pause between emails, or review each one and click Send yourself.

Your data is stored only in your browser: there is no server, no account and no tracking. Emails are sent through your own Gmail account.

![Job Mailer side panel](docs/screenshot.png)

## Features

- **One email per company.** Each address gets its own message, so no company sees the others.
- **Paste many emails at once.** Text copied from websites, PDFs or spreadsheets is cleaned and split into one email per row. Duplicate addresses are flagged.
- **No double sends.** Companies you already emailed are skipped, unless you choose to send to them again.
- **Saved setup.** Your subject and message, plus optional attachments (your CV or any other files), are saved once and reused every time.
- **Two sending modes.**
  - *Send automatically*: after a final review of the recipients, account, subject and attachments, emails go out one by one with a pause of at least 30 seconds.
  - *Wait for me*: each email waits in its own tab until you send it (up to 5 open at a time).
- **Live progress.** The side panel shows the status of every email and a countdown to the next one.
- **Multiple Gmail accounts.** Choose which signed-in account to send from. Once the extension knows the account's address, it checks that the right account opened before sending.
- **Tidy tabs.** Each tab can be closed automatically after its email is sent.

## Installation

### From source (developer mode)

1. Download or clone this repository:
   ```
   git clone https://github.com/hussienkamalelden/job-mailer-extension.git
   ```
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the project folder.
5. Pin **Job Mailer** from the extensions (puzzle) menu.

It also works in Microsoft Edge and other Chromium browsers (version 120 or later).

## Usage

1. Open Gmail in a tab once, so the extension can find your signed-in accounts.
2. Click the Job Mailer icon to open the side panel.
3. Set up your **Message** (subject and body). Optionally add your **CV / Attachments** (PDF, Word, text or images, up to 20 MB in total).
4. Add the recipient emails.
5. Choose your options and click **Start**. In automatic mode you'll see a summary to confirm before anything is sent.

> Tip: try it first with your own email address to check how the message and attachment look.

## How it works

1. For each address, the background worker opens a Gmail compose tab in the background, with the recipient, subject and body filled in.
2. A content script attaches your files (if any) to the compose window and waits for the upload to finish.
3. In automatic mode it clicks Send, confirms the email was sent, then waits before the next one. In manual mode it leaves the tab ready for you.

If something goes wrong (for example Gmail shows a warning), that email is marked for your attention and its tab stays open.

The side panel stays open while this runs, and the queue keeps going even if you close the panel.

## Privacy

- Recipients, message and settings are stored in `chrome.storage.local`. Attachments are stored in the extension's IndexedDB. Both stay on your device.
- Nothing is sent to the developer or to any other server. Your message and attachments go only to Gmail (Google) when an email is sent from your account, and from there to the recipients you chose.
- No analytics, no remote code.
- Uninstalling the extension removes all stored data.

Full policy: [PRIVACY.md](PRIVACY.md)

### Permissions

| Permission | Why it's needed |
| --- | --- |
| `storage`, `unlimitedStorage` | Save your recipients, message, settings and attachments locally. |
| `sidePanel` | Show the interface as a side panel. |
| `alarms` | Close each tab shortly after its email is sent. |
| `https://mail.google.com/*` | Open compose tabs, attach your files, send, and detect your signed-in accounts. |

## Project structure

```
manifest.json      Extension manifest (Manifest V3)
background.js      Service worker: runs the send queue
content.js         Runs in Gmail compose tabs: attaches files and sends
sidepanel.html     Side panel UI
sidepanel.css
sidepanel.js
shared.js          Settings and email parsing shared by the panel and worker
db.js              IndexedDB storage for attachments
icons/             Extension icons
docs/              Screenshots for this README
PRIVACY.md         Privacy policy
LICENSE            MIT No Attribution
```

## Limitations

- **Desktop only.** Chrome on Android and iOS doesn't support extensions.
- **Depends on Gmail's interface.** If Gmail changes its compose page, attaching or sending may need an update.
- **Gmail sending limits apply.** Free Gmail accounts can send about 500 emails a day. The pause between emails (30 seconds or more) helps avoid being flagged as spam.
- **Very long messages.** The message is passed to Gmail in the page address, so keep it to a normal email length.

## Contributing

Bug reports and suggestions are welcome: [open an issue](https://github.com/hussienkamalelden/job-mailer-extension/issues). For larger changes, please open an issue first to discuss them, then send a pull request.

If Job Mailer helps you, a ⭐ on the repository is appreciated.

Contact: hussien.kamal92@gmail.com

## License

[MIT No Attribution (MIT-0)](LICENSE). Use, copy, modify and share it freely, with or without credit.
