import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analyzer"))
from indexer import analyze


class BackendFlows(unittest.TestCase):
    def test_container_launches_mounts_and_worker_dispatch(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {
                "src/shop/__init__.py": "",
                "src/shop/routes.py": """
                    from fastapi import APIRouter
                    routes = APIRouter(prefix="/orders")
                    @routes.get("/{id}")
                    def read(id): pass
                """,
                "src/shop/app.py": """
                    from fastapi import FastAPI
                    from .routes import routes as orders
                    def factory():
                        app = FastAPI()
                        for group in (orders,):
                            app.include_router(group, prefix="/api")
                        app.include_router(orders, prefix="/mirror")
                        return app
                """,
                "src/shop/task.py": """
                    class Queue:
                        def send(self): pass
                    def handler(event, context): process(Queue())
                    def process(queue: Queue): queue.send()
                    if __name__ == "__main__": handler({}, None)
                """,
                "docker/api.Dockerfile": 'FROM python:3\nCMD ["uvicorn", "shop.app:factory", "--factory"]',
                "docker/worker.Dockerfile": 'FROM python:3\nENTRYPOINT ["python"]\nCMD ["-m", "shop.task"]',
                "docker/event.Dockerfile": 'FROM public.ecr.aws/lambda/python:3.12\nCMD ["shop.task.handler"]',
                "Dockerfile": 'FROM python AS build\nCMD ["uvicorn","shop.app:factory"]\nFROM python\nCMD $COMMAND',
                "other.Dockerfile": 'FROM python\nCMD ["shop.task.handler"]',
            }
            for path, content in files.items():
                file = root / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(dedent(content).strip())
            graph = analyze(root)
        nodes = {n["id"]: n for n in graph["nodes"]}
        edges = {(nodes[e["from"]]["label"], nodes[e["to"]]["label"], e["label"]) for e in graph["edges"]}
        self.assertEqual({n["label"] for n in nodes.values() if n.get("launchRole")},
                         {"Backend API · api", "Python process · worker", "Lambda · handler"})
        for pair in [("Backend API · api", "factory", "starts"), ("Python process · worker", "__main__", "starts"),
                     ("Lambda · handler", "handler", "starts"), ("handler", "process", "calls"),
                     ("process", "Queue.send", "calls")]:
            self.assertIn(pair, edges)
        for route in ["GET /api/orders/{id}", "GET /mirror/orders/{id}"]:
            self.assertIn(("factory", route, "registers"), edges)
            self.assertIn((route, "read", "handles"), edges)
            self.assertTrue(any(n["label"] == route and n.get("mountedRoute") for n in nodes.values()))
        self.assertEqual(len(graph["edges"]), len({e["id"] for e in graph["edges"]}))


if __name__ == "__main__":
    unittest.main()
