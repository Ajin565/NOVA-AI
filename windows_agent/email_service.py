"""Real email composition and confirmation-gated SMTP delivery."""

from __future__ import annotations

import secrets
import smtplib
import time
import urllib.parse
import webbrowser
from dataclasses import asdict, dataclass
from email.message import EmailMessage
from pathlib import Path
from typing import Any

from .config import AgentConfig
from .security import is_valid_email_address


@dataclass
class PendingEmail:
    confirmation_id: str
    recipient: str
    subject: str
    body: str
    attachment_path: str | None
    created_at: float

    def preview(self) -> dict[str, Any]:
        return {
            "confirmationId": self.confirmation_id,
            "recipient": self.recipient,
            "subject": self.subject,
            "bodyPreview": self.body[:400],
            "attachment": Path(self.attachment_path).name if self.attachment_path else None,
        }


class EmailService:
    """Prepares real emails and sends strictly after explicit user confirmation."""

    def __init__(self, config: AgentConfig) -> None:
        self.config = config
        self._pending: dict[str, PendingEmail] = {}

    def compose_email(
        self,
        *,
        recipient: str,
        subject: str,
        body: str,
        attachment_path: str | None = None,
        open_client_draft: bool = True,
    ) -> dict[str, Any]:
        clean_to = recipient.strip()
        if not is_valid_email_address(clean_to):
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Invalid recipient email address: '{recipient}'.",
                "verified": False,
            }
        if not subject.strip() or not body.strip():
            return {
                "ok": False,
                "status": "Failed",
                "summary": "Email subject and body are both required.",
                "verified": False,
            }

        valid_attachment: str | None = None
        if attachment_path:
            p = Path(attachment_path).expanduser().resolve()
            if not p.exists() or not p.is_file():
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"Attachment file not found: {attachment_path}",
                    "verified": False,
                }
            valid_attachment = str(p)

        confirmation_id = f"mail_{secrets.token_urlsafe(8)}"
        pending = PendingEmail(
            confirmation_id=confirmation_id,
            recipient=clean_to,
            subject=subject.strip()[:240],
            body=body.strip()[:20_000],
            attachment_path=valid_attachment,
            created_at=time.time(),
        )
        self._pending[confirmation_id] = pending

        mailto_url = (
            f"mailto:{urllib.parse.quote(clean_to)}"
            f"?subject={urllib.parse.quote(pending.subject)}"
            f"&body={urllib.parse.quote(pending.body[:1800])}"
        )

        if open_client_draft and self.config.is_windows:
            try:
                webbrowser.open(mailto_url)
            except Exception:
                pass

        return {
            "ok": True,
            "status": "Needs user confirmation",
            "summary": (
                f"Prepared email to {clean_to} ('{pending.subject}'). "
                "Review recipient, subject, and body, then confirm explicitly before sending."
            ),
            "pendingEmail": pending.preview(),
            "mailtoUrl": mailto_url,
            "smtpConfigured": bool(self.config.smtp_user and self.config.smtp_password),
            "verified": False,
        }

    def send_confirmed_email(self, confirmation_id: str, approved: bool) -> dict[str, Any]:
        pending = self._pending.pop(confirmation_id, None)
        if not pending:
            return {
                "ok": False,
                "status": "Failed",
                "summary": "Email confirmation ID was not found or already handled.",
                "verified": False,
            }

        if not approved:
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Cancelled email to {pending.recipient}. Nothing was sent.",
                "verified": True,
            }

        if not (self.config.smtp_user and self.config.smtp_password):
            return {
                "ok": False,
                "status": "Waiting for permission",
                "summary": (
                    "SMTP credentials (SMTP_USER / SMTP_PASSWORD) are not configured in windows_agent/.env. "
                    "Your email draft is ready — send it from your opened mail app or configure SMTP."
                ),
                "verified": False,
            }

        msg = EmailMessage()
        msg["From"] = self.config.email_from or self.config.smtp_user
        msg["To"] = pending.recipient
        msg["Subject"] = pending.subject
        msg.set_content(pending.body)

        if pending.attachment_path:
            data = Path(pending.attachment_path).read_bytes()
            msg.add_attachment(
                data,
                maintype="application",
                subtype="octet-stream",
                filename=Path(pending.attachment_path).name,
            )

        try:
            with smtplib.SMTP(self.config.smtp_host, self.config.smtp_port, timeout=15) as server:
                server.starttls()
                server.login(self.config.smtp_user, self.config.smtp_password)
                server.send_message(msg)
            return {
                "ok": True,
                "status": "Completed and verified",
                "summary": f"Email sent and accepted by {self.config.smtp_host} for {pending.recipient}.",
                "verified": True,
            }
        except Exception as exc:
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"SMTP send failed: {str(exc)[:180]}",
                "verified": False,
            }

    def list_pending(self) -> list[dict[str, Any]]:
        return [asdict(item) for item in self._pending.values()]
