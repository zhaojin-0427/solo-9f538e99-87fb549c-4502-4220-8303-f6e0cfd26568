"""端到端 API 测试（Flask test_client + 临时 SQLite）。

覆盖关键业务流程：
健康检查 -> 现行实测 -> 试挂（晒/不晒/擦边）-> 登记闸门 ->
无效校正失败沿用原实测 -> 有效校正切换 -> 待挪清单按同一份现行实测派生 ->
重启式重建 app 后数据仍在 -> 多笔并发登记全部保留（连续登记的服务端基础）。
"""

import json
import os
import tempfile
import threading
import unittest

_TMP = tempfile.mkdtemp(prefix="wall-api-test-")
os.environ["WALL_DB"] = os.path.join(_TMP, "api_test.db")

from app import create_app  # noqa: E402
from app import db  # noqa: E402

V2_CORRECTION = {
    "wall_width": 400,
    "wall_height": 260,
    "spot_width": 120,
    "spot_height": 80,
    "note": "测试校正：光斑改向右下",
    "points": [
        {"t": "09:00:00", "x": 10, "y": 60},
        {"t": "09:20:00", "x": 70, "y": 90},
        {"t": "09:40:00", "x": 130, "y": 120},
        {"t": "10:00:00", "x": 190, "y": 150},
        {"t": "10:20:00", "x": 250, "y": 180},
    ],
}

SUN_RECT = {"x": 150, "y": 120, "w": 80, "h": 60}
SAFE_RECT_A01 = {"x": 280, "y": 180, "w": 100, "h": 70}
EDGE_RECT = {"x": 370, "y": 50, "w": 30, "h": 80}  # 仅在末测点与光斑共边


class ApiFlowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = create_app(db_path=os.environ["WALL_DB"])
        cls.client = cls.app.test_client()

    def j(self, resp):
        return resp.get_json()

    def test_01_health_and_seed_state(self):
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(self.j(r)["ok"])

        r = self.client.get("/api/state")
        self.assertEqual(r.status_code, 200)
        s = self.j(r)["state"]
        self.assertEqual(s["version"], 1)
        self.assertEqual(len(s["points"]), 5)
        self.assertEqual(s["range"]["start_label"], "09:00:00")
        self.assertEqual(s["range"]["end_label"], "10:20:00")

        r = self.client.get("/")
        self.assertEqual(r.status_code, 200)
        self.assertIn("窗光直晒核对页", r.get_data(as_text=True))

        r = self.client.get("/static/app.js")
        self.assertEqual(r.status_code, 200)
        r = self.client.get("/static/styles.css")
        self.assertEqual(r.status_code, 200)

    def test_02_check_sun_periods(self):
        r = self.client.post("/api/check", json=SUN_RECT)
        self.assertEqual(r.status_code, 200)
        body = self.j(r)
        self.assertTrue(body["sunlit"])
        self.assertEqual(len(body["periods"]), 1)
        p = body["periods"][0]
        self.assertAlmostEqual(p["start"], 32800, delta=1e-6)
        self.assertAlmostEqual(p["end"], 36800, delta=1e-6)
        self.assertEqual(p["start_label"], "09:06:40")
        self.assertEqual(p["end_label"], "10:13:20")

    def test_03_check_safe_and_edge(self):
        r = self.client.post("/api/check", json=SAFE_RECT_A01)
        body = self.j(r)
        self.assertFalse(body["sunlit"])
        self.assertEqual(body["periods"], [])

        r = self.client.post("/api/check", json=EDGE_RECT)
        body = self.j(r)
        self.assertFalse(body["sunlit"], "擦边不应计为直晒：%s" % body["periods"])

    def test_04_rect_outside_wall_rejected(self):
        r = self.client.post("/api/check", json={"x": 390, "y": 0, "w": 50, "h": 50})
        self.assertEqual(r.status_code, 400)
        self.assertFalse(self.j(r)["ok"])

    def test_05_register_sunlit_rejected_and_not_stored(self):
        r = self.client.post(
            "/api/positions", json={"name": "不该入库的晒位", **SUN_RECT}
        )
        self.assertEqual(r.status_code, 422)
        body = self.j(r)
        self.assertFalse(body["ok"])
        self.assertEqual(body["code"], "SUNLIT_REJECTED")
        self.assertTrue(body["sunlit"])

        r = self.client.get("/api/positions")
        names = [p["name"] for p in self.j(r)["positions"]]
        self.assertNotIn("不该入库的晒位", names)
        self.assertEqual(len(names), 2)  # 只有两条种子登记

    def test_06_register_safe_accepted(self):
        safe = {"x": 300, "y": 180, "w": 80, "h": 60}
        r = self.client.post(
            "/api/positions", json={"name": "测试安全位 T1", **safe}
        )
        self.assertEqual(r.status_code, 201, r.get_data(as_text=True))
        body = self.j(r)
        self.assertTrue(body["ok"])
        self.assertEqual(body["position"]["meas_version"], 1)

        r = self.client.get("/api/positions")
        self.assertEqual(len(self.j(r)["positions"]), 3)

    def test_07_invalid_correction_keeps_original(self):
        bad_payloads = [
            {"wall_width": 0, "wall_height": 260, "spot_width": 120,
             "spot_height": 80, "points": V2_CORRECTION["points"]},
            {"wall_width": 400, "wall_height": 260, "spot_width": 120,
             "spot_height": 80, "points": [
                 {"t": "09:00:00", "x": 1, "y": 1},
                 {"t": "09:00:00", "x": 2, "y": 2}]},  # 时刻重复
            {"wall_width": 400, "wall_height": 260, "spot_width": 120,
             "spot_height": 80, "points": [
                 {"t": "昨天", "x": 1, "y": 1},
                 {"t": "09:10:00", "x": 2, "y": 2}]},
            {"wall_width": 400, "wall_height": 260, "spot_width": 120,
             "spot_height": 80, "points": [{"t": "09:00:00", "x": 1, "y": 1}]},
        ]
        for payload in bad_payloads:
            r = self.client.post("/api/correct", json=payload)
            self.assertEqual(r.status_code, 400, payload)
            self.assertFalse(self.j(r)["ok"])

        # 现行版本仍是 v1，A-01 仍安全，待挪清单为空。
        s = self.j(self.client.get("/api/state"))["state"]
        self.assertEqual(s["version"], 1)
        r = self.client.get("/api/tomove")
        body = self.j(r)
        self.assertEqual(body["active_version"], 1)
        self.assertEqual(body["count"], 0)

    def test_08_valid_correction_switches_and_tomove_derived(self):
        r = self.client.post("/api/correct", json=V2_CORRECTION)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        s = self.j(r)["state"]
        self.assertEqual(s["version"], 2)

        r = self.client.get("/api/tomove")
        body = self.j(r)
        self.assertEqual(body["active_version"], 2)
        names = {it["name"]: it for it in body["items"]}
        self.assertIn("挂位 A-01 · 右下", names)
        self.assertNotIn("挂位 A-02 · 左上", names)
        a01 = names["挂位 A-01 · 右下"]
        self.assertEqual(len(a01["periods"]), 1)
        p = a01["periods"][0]
        self.assertAlmostEqual(p["start"], 35400, delta=1e-6)
        self.assertAlmostEqual(p["end"], 37200, delta=1e-6)
        self.assertEqual(p["start_label"], "09:50:00")
        self.assertEqual(p["end_label"], "10:20:00")

        # 测试安全位 T1 在 v2 下也被扫到 -> 同样进入待挪（原登记保留）。
        self.assertIn("测试安全位 T1", names)

        # 原登记一条不少。
        r = self.client.get("/api/positions")
        self.assertEqual(len(self.j(r)["positions"]), 3)
        for p_item in self.j(r)["positions"]:
            self.assertEqual(p_item["meas_version"], 1)  # 入账版本快照不变

    def test_09_failed_correction_after_v2_keeps_v2(self):
        r = self.client.post("/api/correct", json={"points": []})
        self.assertEqual(r.status_code, 400)
        s = self.j(self.client.get("/api/state"))["state"]
        self.assertEqual(s["version"], 2)

    def test_10_persistence_across_app_rebuild(self):
        # 用同一 DB 文件重建 app（模拟容器/进程重启），数据应保留。
        app2 = create_app(db_path=os.environ["WALL_DB"])
        c2 = app2.test_client()
        s = c2.get("/api/state").get_json()["state"]
        self.assertEqual(s["version"], 2)
        positions = c2.get("/api/positions").get_json()["positions"]
        self.assertEqual(len(positions), 3)
        tomove = c2.get("/api/tomove").get_json()
        self.assertEqual(tomove["count"], 2)  # A-01 + 测试安全位 T1


class ConcurrentRegistrationTest(unittest.TestCase):
    """连续登记的服务端基础：多笔在途登记并发到达时，每一笔都必须独立落库，
    清单按 id 保留全部记录，不允许后写覆盖/丢失先写。"""

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.mkdtemp(prefix="wall-concurrent-test-")
        cls.db_path = os.path.join(cls._tmp, "concurrent.db")
        cls.app = create_app(db_path=cls.db_path)
        cls.client = cls.app.test_client()

    def test_11_concurrent_safe_registrations_all_persisted(self):
        # 种子库有 2 条登记；再并发登记 8 个互不重叠的安全位。
        # v1 光斑沿左下->右上移动，墙右下条带（x≥240、y≥210）全程不晒；
        # 每位宽 16cm、间隔 2cm，末位右边界 366+16=382 ≤ 墙宽 400。
        payloads = [
            {"name": f"并发位 C{i:02d}", "x": 240 + i * 18, "y": 210.0,
             "w": 16.0, "h": 30.0}
            for i in range(8)
        ]
        # 先确认这些位置按 v1 确实全程不晒（否则测试前提不成立）。
        for p in payloads:
            r = self.client.post(
                "/api/check",
                json={k: p[k] for k in ("x", "y", "w", "h")},
            )
            self.assertEqual(r.status_code, 200, p)
            self.assertFalse(r.get_json()["sunlit"], p)

        results = []
        errors = []

        def worker(payload):
            try:
                resp = self.client.post("/api/positions", json=payload)
                results.append((resp.status_code, resp.get_json()))
            except Exception as exc:  # pragma: no cover - 并发异常应直接暴露
                errors.append(repr(exc))

        threads = [threading.Thread(target=worker, args=(p,)) for p in payloads]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(errors, [])
        self.assertEqual(len(results), len(payloads))
        self.assertTrue(all(status == 201 for status, _ in results), results)

        r = self.client.get("/api/positions")
        positions = r.get_json()["positions"]
        # 2 条种子 + 8 笔并发 = 10 条，一条都不能少（对应“两笔都成功须保留两条”）。
        self.assertEqual(len(positions), 10)
        names = [p["name"] for p in positions]
        for p in payloads:
            self.assertIn(p["name"], names)
        self.assertEqual(len(set(names)), len(names))  # 无重复行
        ids = [p["id"] for p in positions]
        self.assertEqual(ids, sorted(ids))  # 清单按 id 稳定排序

    def test_12_concurrent_sunlit_rejections_persist_nothing(self):
        # 并发晒位登记全部 422，且不会写入任何新记录。
        before = len(self.client.get("/api/positions").get_json()["positions"])
        payloads = [
            {"name": f"并发晒位 S{i}", **SUN_RECT, "x": SUN_RECT["x"] + i}
            for i in range(5)
        ]
        statuses = []

        def worker(payload):
            resp = self.client.post("/api/positions", json=payload)
            statuses.append((resp.status_code, resp.get_json().get("code")))

        threads = [threading.Thread(target=worker, args=(p,)) for p in payloads]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(len(statuses), len(payloads))
        self.assertTrue(all(s == (422, "SUNLIT_REJECTED") for s in statuses), statuses)
        after = len(self.client.get("/api/positions").get_json()["positions"])
        self.assertEqual(after, before)  # 被拒一笔都不入库


if __name__ == "__main__":
    unittest.main(verbosity=2)
