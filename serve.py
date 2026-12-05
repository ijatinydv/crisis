from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse

from apps.api.main import app

WEB_ROOT = Path(__file__).parent / "apps" / "web" / "dist"


# serves the compiled single page app from the same origin as the api
async def serve_frontend(asset_path: str = "") -> FileResponse:
    if asset_path == "api" or asset_path.startswith("api/"):
        raise HTTPException(status_code=404)
    root = WEB_ROOT.resolve()
    requested = (root / asset_path).resolve()
    if not requested.is_relative_to(root):
        raise HTTPException(status_code=404)
    if not requested.is_file():
        requested = root / "index.html"
    if not requested.is_file():
        raise HTTPException(status_code=404, detail="Frontend build is missing")
    return FileResponse(requested)


app.add_api_route("/{asset_path:path}", serve_frontend, methods=["GET"], include_in_schema=False)
