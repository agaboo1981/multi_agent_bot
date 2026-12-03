"""File management supporting PDF, DOCX, TXT, MD, CSV, XLSX on Drive/local storage."""

from __future__ import annotations

import csv
import hashlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager

ALLOWED_EXTENSIONS = {
    ".pdf",
    ".docx",
    ".txt",
    ".md",
    ".csv",
    ".xlsx",
    ".json",
    ".py",
    ".yaml",
    ".yml",
}

TENANT_WRITABLE_EXTENSIONS = {
    ".txt",
    ".md",
    ".json",
    ".csv",
    ".yaml",
    ".yml",
    ".py",
    ".html",
    ".css",
    ".js",
    ".ts",
    ".tsx",
}

_TENANT_SEGMENT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")

_MIME_TYPES: dict[str, str] = {
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".py": "text/x-python",
    ".html": "text/html",
    ".css": "text/css",
    ".js": "application/javascript",
    ".ts": "text/typescript",
    ".tsx": "text/tsx",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}


@dataclass
class FileReadResult:
    """Result of reading and validating a document."""

    path: Path
    file_type: str
    size_bytes: int
    raw_text: str
    wrapped_text: str
    metadata: dict[str, Any]


class FileManager:
    """Manages uploads, generated documents, and safe parsing with size/type limits."""

    def __init__(self, settings: SystemSettings) -> None:
        self.settings = settings
        self.settings.ensure_directories()

    @staticmethod
    def sanitize_filename(filename: str) -> str:
        base = Path(filename).name
        cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", base).strip("._")
        return cleaned or "document.txt"

    def validate_extension(self, filename: str) -> str:
        ext = Path(filename).suffix.lower()
        if ext not in ALLOWED_EXTENSIONS:
            raise ValueError(
                f"Unsupported file type '{ext}'. Allowed: {', '.join(sorted(ALLOWED_EXTENSIONS))}"
            )
        return ext

    def validate_size(self, size_bytes: int) -> None:
        if size_bytes > self.settings.max_upload_file_bytes:
            mb = self.settings.max_upload_file_bytes / (1024 * 1024)
            raise ValueError(
                f"File size ({size_bytes} bytes) exceeds limit of {mb:.1f} MB."
            )

    def resolve_safe_path(self, filename_or_path: str, bucket: str = "uploads") -> Path:
        """Resolve a path strictly inside uploads, generated, or workspaces."""
        bucket_map = {
            "uploads": self.settings.uploads_dir,
            "generated": self.settings.generated_dir,
            "workspaces": self.settings.workspaces_dir,
        }
        if bucket not in bucket_map:
            raise ValueError(f"Invalid file bucket '{bucket}'.")
        root = bucket_map[bucket].resolve()

        candidate = Path(filename_or_path)
        if not candidate.is_absolute():
            candidate = (root / candidate).resolve()
        else:
            candidate = candidate.resolve()

        if candidate != root and root not in candidate.parents:
            # Also permit reading from uploads or generated when referencing by name
            for alt_root in (self.settings.uploads_dir.resolve(), self.settings.generated_dir.resolve()):
                alt_cand = (alt_root / Path(filename_or_path).name).resolve()
                if alt_cand.exists():
                    return alt_cand
            raise PermissionError(f"Path traversal blocked: '{filename_or_path}' is outside {root}.")
        return candidate

    def save_uploaded_bytes(self, filename: str, data: bytes) -> Path:
        """Validate and save uploaded file bytes into uploads/."""
        self.validate_size(len(data))
        self.validate_extension(filename)
        safe_name = self.sanitize_filename(filename)
        dest = (self.settings.uploads_dir / safe_name).resolve()
        dest.write_bytes(data)
        return dest

    def _extract_file_result(
        self, path: Path, ext: str, max_chars: int
    ) -> FileReadResult:
        size = path.stat().st_size
        self.validate_size(size)
        meta: dict[str, Any] = {"filename": path.name}

        if ext == ".pdf":
            from pypdf import PdfReader

            reader = PdfReader(str(path))
            pages = []
            for idx, page in enumerate(reader.pages, start=1):
                pages.append(f"--- Page {idx} ---\n{page.extract_text() or ''}")
            raw_text = "\n".join(pages)
            meta["page_count"] = len(reader.pages)

        elif ext == ".docx":
            import docx

            doc = docx.Document(str(path))
            parts = [p.text for p in doc.paragraphs if p.text.strip()]
            for table in doc.tables:
                for row in table.rows:
                    parts.append(" | ".join(cell.text.strip() for cell in row.cells))
            raw_text = "\n".join(parts)
            meta["paragraph_count"] = len(doc.paragraphs)
            meta["table_count"] = len(doc.tables)

        elif ext == ".csv":
            df = pd.read_csv(path)
            meta["rows"] = int(len(df))
            meta["columns"] = list(df.columns)
            preview = df.head(30).to_string(index=False)
            raw_text = (
                f"CSV Shape: {df.shape[0]} rows x {df.shape[1]} columns\n"
                f"Columns: {', '.join(map(str, df.columns))}\n\n"
                f"Preview (first 30 rows):\n{preview}"
            )

        elif ext == ".xlsx":
            xls = pd.ExcelFile(path)
            meta["sheets"] = xls.sheet_names
            sheet_parts: list[str] = []
            for sheet in xls.sheet_names[:5]:
                df = xls.parse(sheet)
                sheet_parts.append(
                    f"=== Sheet: {sheet} ({df.shape[0]}x{df.shape[1]}) ===\n"
                    f"{df.head(25).to_string(index=False)}"
                )
            raw_text = "\n\n".join(sheet_parts)

        else:
            raw_text = path.read_text(encoding="utf-8", errors="replace")

        truncated = raw_text[:max_chars]
        if len(raw_text) > max_chars:
            truncated += f"\n\n[Truncated at {max_chars} chars; total={len(raw_text)}]"

        wrapped = PermissionManager.wrap_untrusted_data(f"file:{path.name}", truncated)
        return FileReadResult(
            path=path,
            file_type=ext,
            size_bytes=size,
            raw_text=truncated,
            wrapped_text=wrapped,
            metadata=meta,
        )

    def read_document(
        self,
        filename_or_path: str,
        bucket: str = "uploads",
        max_chars: int = 20000,
    ) -> FileReadResult:
        """Read and extract text/tabular summary from PDF, DOCX, TXT, MD, CSV, or XLSX."""
        path = self.resolve_safe_path(filename_or_path, bucket=bucket)
        if not path.exists():
            # Fallback lookup across uploads and generated
            for folder in (self.settings.uploads_dir, self.settings.generated_dir):
                alt = folder / Path(filename_or_path).name
                if alt.exists():
                    path = alt
                    break
        if not path.exists():
            raise FileNotFoundError(f"File not found: {filename_or_path}")

        ext = self.validate_extension(path.name)
        return self._extract_file_result(path, ext, max_chars)

    def save_generated_document(
        self,
        filename: str,
        content: str | list[dict[str, Any]],
        fmt: str | None = None,
    ) -> Path:
        """Generate and save a report (.md, .txt, .docx, .csv, .xlsx) to generated/."""
        safe_name = self.sanitize_filename(filename)
        ext = Path(safe_name).suffix.lower() or f".{(fmt or 'md').lower().lstrip('.')}"
        if not safe_name.endswith(ext):
            safe_name += ext
        self.validate_extension(safe_name)
        dest = (self.settings.generated_dir / safe_name).resolve()

        if ext == ".docx":
            import docx

            doc = docx.Document()
            text = content if isinstance(content, str) else str(content)
            for line in text.splitlines():
                if line.startswith("# "):
                    doc.add_heading(line[2:].strip(), level=1)
                elif line.startswith("## "):
                    doc.add_heading(line[3:].strip(), level=2)
                elif line.startswith("### "):
                    doc.add_heading(line[4:].strip(), level=3)
                else:
                    doc.add_paragraph(line)
            doc.save(str(dest))

        elif ext == ".csv":
            if isinstance(content, list):
                df = pd.DataFrame(content)
                df.to_csv(dest, index=False)
            else:
                # Parse simple CSV text or write directly
                dest.write_text(str(content), encoding="utf-8")

        elif ext == ".xlsx":
            if isinstance(content, list):
                df = pd.DataFrame(content)
            else:
                rows = list(csv.reader(str(content).splitlines()))
                df = pd.DataFrame(rows[1:], columns=rows[0]) if len(rows) > 1 else pd.DataFrame({"content": str(content).splitlines()})
            df.to_excel(dest, index=False)

        else:
            dest.write_text(
                content if isinstance(content, str) else str(content),
                encoding="utf-8",
            )
        return dest

    def list_files(self) -> dict[str, list[dict[str, Any]]]:
        """List files stored in uploads/ and generated/."""
        out: dict[str, list[dict[str, Any]]] = {"uploads": [], "generated": []}
        for bucket, folder in (
            ("uploads", self.settings.uploads_dir),
            ("generated", self.settings.generated_dir),
        ):
            if folder.exists():
                for p in sorted(folder.iterdir()):
                    if p.is_file():
                        out[bucket].append(
                            {
                                "name": p.name,
                                "size_bytes": p.stat().st_size,
                                "path": str(p),
                            }
                        )
        return out

    @staticmethod
    def _validate_tenant_segment(value: str, label: str) -> str:
        """Validate a tenant/workspace/user/task identifier segment safely."""
        if not isinstance(value, str) or not _TENANT_SEGMENT_RE.fullmatch(value):
            raise ValueError(
                f"Invalid {label}: must match ^[a-zA-Z0-9_-]{{1,80}}$."
            )
        return value

    def resolve_tenant_path(
        self,
        user_id: str,
        workspace_id: str,
        filename: str,
        bucket: str = "generated",
        task_id: str | None = None,
    ) -> Path:
        """Resolve a path strictly confined within the tenant's workspace root without symlink escapes."""
        clean_ws = self._validate_tenant_segment(workspace_id, "workspace_id")
        clean_uid = self._validate_tenant_segment(user_id, "user_id")
        if task_id is not None:
            clean_tid = self._validate_tenant_segment(task_id, "task_id")
            sub_parts = ("users", clean_uid, "tasks", clean_tid)
        else:
            if bucket not in ("generated", "uploads"):
                raise ValueError(f"Invalid tenant bucket '{bucket}'.")
            sub_parts = ("users", clean_uid, bucket)

        if not isinstance(filename, str) or not filename.strip():
            raise ValueError("Filename is required.")
        if (
            "\x00" in filename
            or ".." in filename
            or "/" in filename
            or "\\" in filename
            or filename.startswith("~")
        ):
            raise PermissionError(f"Path traversal blocked in tenant filename '{filename}'.")

        base_workspaces = self.settings.workspaces_dir.resolve()
        cur = self.settings.workspaces_dir / clean_ws
        if cur.is_symlink():
            raise PermissionError("Symlink escape blocked in tenant workspace directory.")
        for part in sub_parts:
            cur = cur / part
            if cur.is_symlink():
                raise PermissionError("Symlink escape blocked in tenant path.")

        tenant_root = cur.resolve()
        if not tenant_root.is_relative_to(base_workspaces):
            raise PermissionError("Tenant root escapes workspaces directory.")

        candidate_unres = cur / filename
        if candidate_unres.is_symlink():
            raise PermissionError(f"Symlink file blocked: '{filename}'.")

        resolved = candidate_unres.resolve()
        if resolved == tenant_root or not resolved.is_relative_to(tenant_root):
            raise PermissionError(
                f"Path traversal blocked: '{filename}' escapes tenant root."
            )
        return resolved

    def save_tenant_artifact(
        self,
        user_id: str,
        workspace_id: str,
        task_id: str,
        filename: str,
        content: str,
        kind: str = "document",
    ) -> dict[str, Any]:
        """Write a tenant-scoped text/markdown/json/csv artifact and return only a logical metadata reference."""
        clean_ws = self._validate_tenant_segment(workspace_id, "workspace_id")
        clean_uid = self._validate_tenant_segment(user_id, "user_id")
        clean_tid = self._validate_tenant_segment(task_id, "task_id")

        # Validate raw filename for traversal/symlink before sanitizing
        self.resolve_tenant_path(
            user_id=clean_uid,
            workspace_id=clean_ws,
            filename=filename,
            task_id=clean_tid,
        )
        clean_name = self.sanitize_filename(filename)
        if not Path(clean_name).suffix:
            clean_name = f"{clean_name}.md"
        ext = Path(clean_name).suffix.lower()
        if ext not in TENANT_WRITABLE_EXTENSIONS:
            raise ValueError(
                f"Unsupported artifact file type '{ext}'. Allowed: {', '.join(sorted(TENANT_WRITABLE_EXTENSIONS))}"
            )

        dest = self.resolve_tenant_path(
            user_id=clean_uid,
            workspace_id=clean_ws,
            filename=clean_name,
            task_id=clean_tid,
        )
        text_data = content if isinstance(content, str) else str(content)
        raw_bytes = text_data.encode("utf-8")
        self.validate_size(len(raw_bytes))

        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists() and dest.is_symlink():
            raise PermissionError(f"Symlink file blocked: '{clean_name}'.")
        dest.write_bytes(raw_bytes)

        checksum = hashlib.sha256(raw_bytes).hexdigest()
        return {
            "title": clean_name,
            "kind": kind or "document",
            "storageRef": f"workspace://{clean_ws}/users/{clean_uid}/tasks/{clean_tid}/{clean_name}",
            "mimeType": _MIME_TYPES.get(ext, "text/plain"),
            "sizeBytes": len(raw_bytes),
            "checksum": checksum,
            "metadata": {},
        }

    def read_tenant_document(
        self,
        user_id: str,
        workspace_id: str,
        filename: str,
        bucket: str = "generated",
        task_id: str | None = None,
        max_chars: int = 20000,
    ) -> FileReadResult:
        """Read and extract a document strictly from the caller's tenant workspace."""
        path = self.resolve_tenant_path(
            user_id=user_id,
            workspace_id=workspace_id,
            filename=filename,
            bucket=bucket,
            task_id=task_id,
        )
        if not path.exists() or not path.is_file():
            raise FileNotFoundError(f"File not found: {filename}")

        ext = Path(path.name).suffix.lower()
        if ext not in (ALLOWED_EXTENSIONS | TENANT_WRITABLE_EXTENSIONS):
            raise ValueError(f"Unsupported file type '{ext}'.")
        return self._extract_file_result(path, ext, max_chars)

    def list_tenant_files(
        self,
        user_id: str,
        workspace_id: str,
        task_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """List files inside a tenant's workspace using only logical storageRefs (no host paths)."""
        clean_ws = self._validate_tenant_segment(workspace_id, "workspace_id")
        clean_uid = self._validate_tenant_segment(user_id, "user_id")

        base_workspaces = self.settings.workspaces_dir.resolve()
        ws_dir = self.settings.workspaces_dir / clean_ws
        user_dir = ws_dir / "users" / clean_uid
        if ws_dir.is_symlink() or (ws_dir / "users").is_symlink() or user_dir.is_symlink():
            raise PermissionError("Symlink escape blocked in tenant directory.")
        if not user_dir.exists():
            return []

        user_root = user_dir.resolve()
        if not user_root.is_relative_to(base_workspaces):
            raise PermissionError("Tenant root escapes workspaces directory.")

        entries: list[dict[str, Any]] = []

        def _collect_dir(folder: Path, ref_prefix: str) -> None:
            if not folder.exists() or folder.is_symlink():
                return
            resolved_dir = folder.resolve()
            if not resolved_dir.is_relative_to(user_root):
                return
            for p in sorted(folder.iterdir()):
                if p.is_symlink() or not p.is_file():
                    continue
                if not p.resolve().is_relative_to(user_root):
                    continue
                entries.append(
                    {
                        "name": p.name,
                        "sizeBytes": p.stat().st_size,
                        "storageRef": f"{ref_prefix}/{p.name}",
                        "mimeType": _MIME_TYPES.get(p.suffix.lower(), "application/octet-stream"),
                    }
                )

        if task_id is not None:
            clean_tid = self._validate_tenant_segment(task_id, "task_id")
            tasks_dir = user_dir / "tasks"
            if not tasks_dir.is_symlink():
                _collect_dir(
                    tasks_dir / clean_tid,
                    f"workspace://{clean_ws}/users/{clean_uid}/tasks/{clean_tid}",
                )
            return entries

        for bucket in ("uploads", "generated"):
            _collect_dir(
                user_dir / bucket,
                f"workspace://{clean_ws}/users/{clean_uid}/{bucket}",
            )
        tasks_dir = user_dir / "tasks"
        if tasks_dir.exists() and not tasks_dir.is_symlink():
            for tdir in sorted(tasks_dir.iterdir()):
                if tdir.is_symlink() or not tdir.is_dir():
                    continue
                if not _TENANT_SEGMENT_RE.fullmatch(tdir.name):
                    continue
                _collect_dir(
                    tdir,
                    f"workspace://{clean_ws}/users/{clean_uid}/tasks/{tdir.name}",
                )
        return entries
