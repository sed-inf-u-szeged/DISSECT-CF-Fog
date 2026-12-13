# Email notifications setup

This document describes how to configure job-completion email notifications when running the DISSECT-CF-Fog web application, including using the built-in Postfix container.

## Overview

When email notifications are enabled in the admin UI, the Node.js backend polls for finished simulation jobs (status `DONE` or `FAILED`) and sends an email to the user's address for each eligible job. The subject and body of these emails use configurable templates with placeholders (e.g. `{{jobStatus}}`, `{{userEmail}}`).

## Using the Postfix container (default)

The Docker Compose stack already defines a Postfix mail server and the Node backend depends on it:

- **Compose file:** `modules/docker-compose.yml`
- **Postfix service:** `boky/postfix` image with hostname `dissect.local`
- **Backend:** Reaches Postfix at hostname `postfix` on port `587` on the default Docker network

The backend ([`modules/webapp/backend/services/email-service.js`](../modules/webapp/backend/services/email-service.js)) uses these defaults:

| Setting   | Default value           |
|----------|-------------------------|
| SMTP host | `postfix`               |
| SMTP port | `587`                  |
| Secure   | `false`                 |
| From     | `no-reply@dissect.local` |

**No extra environment variables are required** for the default setup. Start the stack with:

```bash
cd modules
docker-compose up -d
```

Ensure both `node-backend` and `postfix` are running on the same Docker network so that the hostname `postfix` resolves. Compose does not publish the relay's SMTP port. The bundled relay does not offer STARTTLS to the backend because it has no trusted certificate. This does not disable TLS certificate verification for an external SMTP server or change Postfix's outbound TLS settings.

## Enabling notifications in the app

1. Log in as an **admin** user.
2. Open **Email Settings** from the sidebar.
3. Turn on **Enable job-completion email notifications**.
4. Optionally choose a predefined template or edit the subject and HTML body (see the placeholders list on the page).
5. Click **Save**.

The backend runs a periodic task (default every 30 seconds) to find finished jobs that have not yet been notified and sends the emails. A job is marked after a successful SMTP send, so later polls normally skip it. The send and the database update are separate operations, so this is not an exactly-once delivery guarantee. Successful jobs are only eligible once quota accounting is recorded.

## Optional environment variables

You can override the defaults by setting these environment variables for the Node backend:

| Variable                     | Default   | Description |
|-----------------------------|------------|-------------|
| `SMTP_HOST`                 | `postfix`  | SMTP server hostname (e.g. your relay or external SMTP). |
| `SMTP_PORT`                 | `587`      | SMTP port. |
| `MAIL_FROM`                 | `no-reply@dissect.local` | Sender address used in outgoing emails. |
| `NOTIFICATION_POLL_INTERVAL_MS` | `30000` | How often (in milliseconds) the backend checks for finished jobs to notify. |

### Docker Compose

To set these in Docker Compose, add an `environment` block under `node-backend` in `modules/docker-compose.yml`, for example:

```yaml
node-backend:
  build: ...
  ports: ...
  depends_on: ...
  environment:
    - MAIL_FROM=no-reply@yourdomain.local
    # - NOTIFICATION_POLL_INTERVAL_MS=60000
```

## Limitations of the built-in Postfix

The `boky/postfix` image is suitable for **local or development** use. It may not deliver reliably to external mailboxes (e.g. Gmail, Outlook). For **production**, use an external SMTP relay such as:

- SendGrid, Mailgun, or similar
- AWS SES
- Your institution’s SMTP server

Set `SMTP_HOST` and `SMTP_PORT` to your relay. If the relay requires authentication, the current email service would need to be extended to pass credentials into the Nodemailer transport (e.g. `auth.user` and `auth.pass`).

## Troubleshooting

- **Emails are not sent**
  - Confirm email notifications are **enabled** in Email Settings (admin UI).
  - Confirm each user has an **email** set in the database (used as the recipient).
  - Check backend logs for `email-service: failed to send job notification` or `email-service: polling error`.

- **Postfix / Docker**
  - Ensure the Node backend container can reach the hostname `postfix` on port `587` (same Docker network). From inside the backend container you can run `nc -zv postfix 587` to test.
  - Ensure `node-backend` has `postfix` in its `depends_on` and that both services are up.

- **403 when opening Email Settings**
  - Only users with the **admin** role can access Email Settings. Use the `promote-admin.js` script (see backend docs) to grant a user the admin role.
