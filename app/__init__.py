"""Flask 应用工厂。"""

from __future__ import annotations

import logging
import os

from flask import Flask

from .db import init_db


def create_app(db_path: str | None = None) -> Flask:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    app = Flask(
        __name__,
        static_folder="static",
        static_url_path="/static",
        template_folder="templates",
    )
    app.config["MAX_CONTENT_LENGTH"] = 1_000_000  # 校正提交上限 1MB
    app.json.ensure_ascii = False

    # 显式 db_path（测试/多库隔离）优先于 WALL_DB 环境变量；为 None 时按
    # 环境变量 -> 默认路径解析。
    db.configure_db_path(db_path)
    # 启动即确保表与种子数据就绪（幂等）。
    init_db(db_path)

    from .routes import bp

    app.register_blueprint(bp)
    return app
