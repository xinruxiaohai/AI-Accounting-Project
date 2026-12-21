"""v0.16.41 · 图片落盘公共模块（AI 截图 / 借贷凭证 / 图标素材库 / 通知配图 / 头像共用）

从 app.py 抽出的「无业务状态」纯函数，行为与抽出前逐行一致：

    _decode_ai_image        Base64（可带 dataURL 前缀）-> (bytes, MIME, 错误)
    _compress_ai_image      Pillow 压缩成 JPEG 展示图，失败回退原图
    _save_ai_image_to_disk  压缩图落盘 static/uploads/，返回访问路径
    _remove_saved_image     按已知前缀删除 static/uploads/ 下的文件
    _save_upload_image      v0.16.53：通知配图上传（multipart FileStorage）落盘 static/uploads/
    _save_avatar_image      v0.16.53：头像落盘 static/uploads/avatars/（uuid 防重名/防穿越）
    _delete_avatar_file     v0.16.53：按 /static/uploads/avatars/ 前缀删除旧头像

边界约定
--------
1. 不依赖 Flask app / 请求上下文，只依赖本文件常量与标准库（Pillow 可选），
   因此蓝图模块（debts_api / icons_api / notify_api ...）可直接 import，不产生循环导入。
2. 上传目录与大小上限唯一定义在这里，app.py 改为 import 复用，不再重复定义。
3. 原图只存在于请求内存中；落盘的永远是 _compress_ai_image 的输出（展示图）。
4. 头像独立子目录 AVATAR_DIR，与账单截图 / 通知配图隔离，避免被截图清理逻辑误删。
"""

from __future__ import annotations

import base64
import datetime
import os
import uuid

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# 通知里的配图 / 账单截图统一存这里，用 /static/uploads/<filename> 访问
UPLOAD_DIR = os.path.join(BASE_DIR, "static", "uploads")
# v0.16.53：用户头像独立子目录，与账单截图 / 通知配图隔离，避免被截图清理逻辑误删
AVATAR_DIR = os.path.join(UPLOAD_DIR, "avatars")
# 通知配图 / 头像上传允许的扩展名（小写，含点）
ALLOWED_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
# 原图直传：5MB 只是告警线（识别不受影响），20MB 是防内存滥用的硬上限。
# 落盘前由 _compress_ai_image 用 Pillow 压缩，展示/存储用压缩图。
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
AI_IMAGE_WARN_BYTES = 5 * 1024 * 1024

# 常见图片 MIME 与落盘后缀的对应关系。前端现在上传原图（jpg/png/webp 都可能），
# 识别成功后由 _compress_ai_image 统一压成 JPEG，这里仍保留全量映射做兜底。
AI_IMAGE_MIME_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}


def _decode_ai_image(image_base64, mime):
    """把前端传来的【原图】Base64（可带 dataURL 前缀）解成 (bytes, 真实 MIME, 错误信息)。

    这里只做合法性与 20MB 硬上限校验；5MB 以上只告警不拦截，原图原样交给视觉模型。
    """
    data = image_base64.strip()
    if data.startswith("data:"):
        header, _, data = data.partition(",")
        if ";" in header:
            mime = header[5:].split(";")[0] or mime
    try:
        raw = base64.b64decode(data, validate=False)
    except (ValueError, TypeError):
        return None, mime, "图片数据不是合法的 Base64"
    if not raw:
        return None, mime, "图片内容是空的，请重新选择截图"
    if len(raw) > AI_IMAGE_WARN_BYTES:
        print(
            "[ai_image] 收到原图 %.1fMB（告警线 %.0fMB），继续用原图识别"
            % (len(raw) / 1024.0 / 1024.0, AI_IMAGE_WARN_BYTES / 1024.0 / 1024.0)
        )
    if len(raw) > MAX_UPLOAD_BYTES:
        return None, mime, "图片不能超过 20MB，请裁剪后再试"
    return raw, mime, None


def _compress_ai_image(raw, mime):
    """识别成功后把原图压成 JPEG 展示图，返回 (压缩字节, 用于落盘的 MIME)。

    设计要点：
    - 输入是【原图】（供 AI 识别的那一份），输出是【压缩图】（仅供展示/存储），
      两者字节语义不同，调用方必须先识别成功、再调本函数，压缩失败也绝不回滚账目。
    - 依赖 Pillow（requirements 尚未列入）：模块不可用时返回 (raw, mime) 原样落盘，
      保证功能可用；报告里给出「requirements.txt 增加 Pillow」的依赖建议。
    - 最长边 1600px（比旧前端 800px 更清晰）、JPEG quality 82、RGB 铺白底去透明通道，
      体积通常降到原图的 1/3~1/10，文字在相册放大时仍可读。
    """
    try:
        from PIL import Image
        import io
    except ImportError:
        print("[ai_image] Pillow 未安装，跳过服务端压缩，按原图落盘")
        return raw, mime
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
        # 透明 PNG/WebP 转 JPEG 前铺白底，避免透明区域变黑块
        if image.mode in ("RGBA", "LA") or (
            image.mode == "P" and "transparency" in image.info
        ):
            background = Image.new("RGB", image.size, (255, 255, 255))
            background.paste(image.convert("RGBA"), mask=image.convert("RGBA").split()[-1])
            image = background
        elif image.mode != "RGB":
            image = image.convert("RGB")
        max_side = 1600
        if max(image.size) > max_side:
            image.thumbnail((max_side, max_side))
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=82, optimize=True)
        compressed = output.getvalue()
        if not compressed or len(compressed) >= len(raw):
            # 压缩没收益（极小图 / 已经是高压缩 JPEG）：原样落盘，避免反而变大
            return raw, mime
        return compressed, "image/jpeg"
    except Exception as error:
        # 压缩失败绝不影响已识别账目，只记录并退回原图
        print("[ai_image] 服务端压缩失败，按原图落盘：%s" % error)
        return raw, mime


def _save_ai_image_to_disk(raw, mime):
    """把【压缩后】的截图字节落盘到 static/uploads/，返回 (访问路径, 错误信息)。

    注意：这里写入的是 _compress_ai_image 的输出（展示图/压缩图），
    不是给视觉模型识别用的原图；原图只存在于请求内存里，不落盘。
    """
    mime = (mime or "").lower()
    if not mime.startswith("image/"):
        return None, "只支持图片文件（jpg / png / webp / gif）"
    extension = AI_IMAGE_MIME_EXTENSIONS.get(mime)
    if extension is None:
        return None, "不支持的图片格式，请用 jpg / png / webp / gif"
    # 时间戳 + 随机串：既能按时间排序，也绝不会撞名互相覆盖
    filename = (
        "shot_"
        + datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        + "_"
        + uuid.uuid4().hex[:8]
        + extension
    )
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as handle:
        handle.write(raw)
    return "/static/uploads/" + filename, None


def _remove_saved_image(image_path):
    """删除 static/uploads/ 下的截图；只认已知前缀，绝不接受任意路径。

    # TODO(v0.12+): 接入云存档后，这里要同时删除云对象，并改由云端返回永久 URL
    """
    if not image_path or not isinstance(image_path, str):
        return
    prefix = "/static/uploads/"
    if not image_path.startswith(prefix):
        return
    target = os.path.join(UPLOAD_DIR, os.path.basename(image_path))
    if os.path.isfile(target):
        try:
            os.remove(target)
        except OSError:
            # 文件被占用/已被删都不影响数据库状态，下次再清
            pass


def _save_upload_image(upload):
    """校验并保存一张图片；返回 (url, None)，失败返回 (None, 中文错误)。"""
    if upload is None or not upload.filename:
        return None, "没有收到文件，字段名应为 file"

    ext = os.path.splitext(upload.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        return None, "只支持 png / jpg / jpeg / gif / webp 图片"

    data = upload.read()
    if not data:
        return None, "图片是空文件"
    if len(data) > MAX_UPLOAD_BYTES:
        return None, "图片不能超过 5MB"

    # 文件名用 uuid 重命名：避免中文名、空格、同名覆盖，也顺带切断路径穿越
    filename = uuid.uuid4().hex + ext
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as handle:
        handle.write(data)
    return "/static/uploads/" + filename, None


def _save_avatar_image(upload):
    """头像专用落盘：存进 static/uploads/avatars/，文件名 uuid 防重名、防路径穿越。

    返回 (访问路径 /static/uploads/avatars/<uuid>.<ext>, None)，失败返回 (None, 中文错误)。
    DB 只存这个相对路径，重启后 Flask 仍能通过 /static 直接服务。
    """
    if upload is None or not upload.filename:
        return None, "没有收到文件，字段名应为 file"
    ext = os.path.splitext(upload.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        return None, "只支持 png / jpg / jpeg / gif / webp 图片"
    data = upload.read()
    if not data:
        return None, "图片是空文件"
    if len(data) > MAX_UPLOAD_BYTES:
        return None, "图片不能超过 5MB"
    # 目录可能被人手动删掉，写前兜底补建
    os.makedirs(AVATAR_DIR, exist_ok=True)
    filename = uuid.uuid4().hex + ext
    with open(os.path.join(AVATAR_DIR, filename), "wb") as handle:
        handle.write(data)
    return "/static/uploads/avatars/" + filename, None


def _delete_avatar_file(url):
    """删除被替换掉的旧头像文件；只认 /static/uploads/avatars/ 前缀，绝不接受任意路径。"""
    prefix = "/static/uploads/avatars/"
    if not url or not url.startswith(prefix):
        return
    name = url[len(prefix):]
    # 阻断任何路径穿越（如 ../）；只接受纯文件名
    if name != os.path.basename(name) or not name:
        return
    path = os.path.join(AVATAR_DIR, name)
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass
