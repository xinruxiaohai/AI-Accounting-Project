"""v0.16.52 · 工单回复邮件辅助函数

从 app.py 抽出的工单回复通知邮件拼装与发送逻辑，行为与抽出前逐行一致：

    _build_feedback_reply_email(to_email, ticket_id, content)  拼装纯文本 + HTML 双版本邮件
    _send_feedback_reply_email(to_email, ticket_id, content)   QQ 邮箱 SMTP(465, SSL) 发送

边界约定
--------
1. SMTP 配置（MAIL_SERVER / MAIL_PORT / MAIL_USER / MAIL_PASSWORD）在**调用时**从
   环境变量读取：app.py 的 load_dotenv() 发生在模块导入中段，若本模块在 import 时
   就读 env 会漏掉 .env 里的配置，因此改为惰性读取，口径与原 app.py 完全一致
   （MAIL_SERVER 默认 smtp.qq.com，MAIL_PORT 默认 465，非法端口回落 465）。
2. 发送失败不抛异常，返回 (False, 错误信息)，由调用方决定是否提示；回复本身已先落库。
3. 不依赖 Flask 请求上下文与 app.py，admin_api.py 直接 import 即可，无循环导入。
"""

from __future__ import annotations

import os
import smtplib
from email.message import EmailMessage
from email.utils import formataddr, formatdate

APP_BRAND_NAME = "智汇账"


def _mail_settings():
    """按原 app.py 口径从环境变量读取 SMTP 配置（调用时读取，确保 .env 已加载）。"""
    server = (os.getenv("MAIL_SERVER") or "smtp.qq.com").strip()
    try:
        port = int(os.getenv("MAIL_PORT") or 465)
    except ValueError:
        port = 465
    user = (os.getenv("MAIL_USER") or "").strip()
    password = (os.getenv("MAIL_PASSWORD") or "").strip()
    return server, port, user, password, bool(user and password)


def _build_feedback_reply_email(to_email, ticket_id, content):
    """拼装工单回复通知邮件（纯文本 + HTML 双版本）。"""
    _server, _port, mail_user, _password, _configured = _mail_settings()
    preview = content if len(content) <= 200 else content[:200] + "…"
    msg = EmailMessage()
    msg["Subject"] = "【%s】您提交的工单 #%s 有了新回复" % (APP_BRAND_NAME, ticket_id)
    msg["From"] = formataddr((APP_BRAND_NAME, mail_user)) if mail_user else APP_BRAND_NAME
    msg["To"] = to_email
    # v0.15：同验证码邮件，工单回复邮件也必须带 Date 头。
    msg["Date"] = formatdate(localtime=True)
    msg.set_content(
        "%s：您提交的工单 #%s 管理员已回复，内容如下：\n\n%s\n\n登录小程序查看完整对话。"
        % (APP_BRAND_NAME, ticket_id, content)
    )
    msg.add_alternative(
        '<div style="font-family:sans-serif;max-width:480px;margin:0 auto">'
        "<h2>%s · 工单 #%s 新回复</h2>"
        '<p style="white-space:pre-wrap">%s</p>'
        "<p>登录小程序查看完整对话。</p></div>" % (APP_BRAND_NAME, ticket_id, preview),
        subtype="html",
    )
    return msg


def _send_feedback_reply_email(to_email, ticket_id, content):
    """用 QQ 邮箱 SMTP(465, SSL) 发工单回复通知。返回 (是否发出, 错误信息)。

    被 reply 接口的 try-except 包裹，发送失败绝不拖垮主流程（回复已先落库）。
    """
    server, port, mail_user, mail_password, configured = _mail_settings()
    if not configured:
        print(
            "[v0.14.2][工单回复邮件][未配置SMTP，仅控制台] -> %s (工单 #%s)"
            % (to_email, ticket_id),
            flush=True,
        )
        return False, "邮箱服务未配置（缺 MAIL_USER/MAIL_PASSWORD）"
    try:
        msg = _build_feedback_reply_email(to_email, ticket_id, content)
        with smtplib.SMTP_SSL(server, port, timeout=10) as smtp:
            smtp.login(mail_user, mail_password)
            smtp.send_message(msg)
        return True, None
    except Exception as exc:  # noqa: BLE001 - 回复已落库，邮件失败只是通知不到位
        return False, str(exc)
