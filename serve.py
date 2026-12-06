from hashlib import sha256
from pathlib import Path

from fastapi import HTTPException, Response
from fastapi.responses import FileResponse, HTMLResponse

from apps.api.main import app

WEB_ROOT = Path(__file__).parent / "apps" / "web" / "dist"


# serves the compiled single page app from the same origin as the api
async def serve_frontend(asset_path: str = "") -> Response:
    if asset_path == "api" or asset_path.startswith("api/"):
        raise HTTPException(status_code=404)
    root = WEB_ROOT.resolve()
    requested = (root / asset_path).resolve()
    if not requested.is_relative_to(root):
        raise HTTPException(status_code=404)
    if not requested.is_file():
        if asset_path.startswith("assets/"):
            raise HTTPException(status_code=404, detail="Frontend asset not found", headers={"Cache-Control": "no-store"})
        requested = root / "index.html"
    if not requested.is_file():
        raise HTTPException(status_code=404, detail="Frontend build is missing")
    if requested == root / "index.html":
        document = requested.read_bytes()
        return HTMLResponse(
            document,
            headers={"Cache-Control": "no-store", "ETag": f'"{sha256(document).hexdigest()}"'},
        )
    return FileResponse(requested)


app.add_api_route("/{asset_path:path}", serve_frontend, methods=["GET"], include_in_schema=False)
