"""
Adaptador de Banco de Dados Supabase para Drexier AI.
Converte chamadas do padrão DB-API (connect, execute, fetchone, fetchall)
diretamente em operações seguras no Supabase (PostgreSQL) através do Supabase Client SDK.
"""

import re
import json
import logging
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional, Tuple, Union

from backend.supabase_client import get_supabase_client

logger = logging.getLogger("drexier.supabase_adapter")


class SupabaseRow(dict):
    """
    Linha de resultado compatível com sqlite3.Row e dicionário.
    Permite acesso tanto por nome de coluna (row["col"]) quanto por índice (row[0]),
    e conversão limpa para dict(row).
    """
    def __init__(self, data: Dict[str, Any], columns: Optional[List[str]] = None):
        super().__init__(data)
        self._columns = columns if columns is not None else list(data.keys())

    def __getitem__(self, key: Union[str, int]) -> Any:
        if isinstance(key, int):
            if 0 <= key < len(self._columns):
                col_name = self._columns[key]
                return super().get(col_name)
            raise IndexError(f"Índice de coluna fora do alcance: {key}")
        if key in self:
            return super().__getitem__(key)
        # Fallbacks seguros para colunas que podem não existir fisicamente no Supabase
        if key == "token_version":
            return 1
        if key in ("agent_adopted_style", "agent_instructions", "business_description", "details"):
            return ""
        if key == "mandatory_responses":
            return "{}"
        return super().get(key, None)

    def get(self, key: Any, default: Any = None) -> Any:
        val = super().get(key, None)
        if val is not None:
            return val
        if key == "token_version":
            return 1 if default is None else default
        if key in ("agent_adopted_style", "agent_instructions", "business_description", "details"):
            return "" if default is None else default
        if key == "mandatory_responses":
            return "{}" if default is None else default
        return default

    def keys(self):
        return self._columns

    def values(self):
        return [self[c] for c in self._columns]

    def items(self):
        return [(c, self[c]) for c in self._columns]


def _format_row_for_app(table: str, row: Dict[str, Any]) -> Dict[str, Any]:
    """
    Normaliza os tipos do Supabase (PostgreSQL) para total compatibilidade
    com o que o backend do Drexier espera:
    - JSONB (dict) -> string JSON para colunas mandatory_responses e metadata
    - Booleans -> int/bool (compatível)
    """
    res = dict(row)
    if table == "users":
        if "token_version" not in res or res["token_version"] is None:
            res["token_version"] = 1
        if "agent_adopted_style" not in res or res["agent_adopted_style"] is None:
            res["agent_adopted_style"] = ""
        if "mandatory_responses" not in res or res["mandatory_responses"] is None:
            res["mandatory_responses"] = "{}"
        if "agent_instructions" not in res or res["agent_instructions"] is None:
            res["agent_instructions"] = ""
        if "business_description" not in res or res["business_description"] is None:
            res["business_description"] = ""
        if "language" not in res or res["language"] is None:
            res["language"] = "Português"
    if "mandatory_responses" in res and isinstance(res["mandatory_responses"], (dict, list)):
        res["mandatory_responses"] = json.dumps(res["mandatory_responses"], ensure_ascii=False)
    if "metadata" in res and isinstance(res["metadata"], (dict, list)):
        res["metadata"] = json.dumps(res["metadata"], ensure_ascii=False)
    if "conversation_history" in res and isinstance(res["conversation_history"], (dict, list)):
        res["conversation_history"] = json.dumps(res["conversation_history"], ensure_ascii=False)
    if "auto_reply_enabled" in res and isinstance(res["auto_reply_enabled"], bool):
        res["auto_reply_enabled"] = 1 if res["auto_reply_enabled"] else 0
    return res


def _apply_where_conditions(query, where_clause: str, params: list, param_offset: int = 0) -> Tuple[Any, int]:
    """Aplica condições da cláusula WHERE tolerando qualquer variação de espaçamento."""
    if not where_clause:
        return query, param_offset

    conds = [c.strip() for c in where_clause.split("AND")]
    p_idx = param_offset

    for cond in conds:
        c_norm = re.sub(r"\s*=\s*", "=", cond)
        # Remove eventuais prefixos de tabela (ex: r.id -> id, ct.id -> id)
        if ">=" in c_norm and "?" in c_norm:
            col_part = c_norm.split(">=")[0].strip()
            col = col_part.split(".")[-1] if "." in col_part else col_part
            query = query.gte(col, params[p_idx])
            p_idx += 1
        elif "<" in c_norm and "?" in c_norm:
            col_part = c_norm.split("<")[0].strip()
            col = col_part.split(".")[-1] if "." in col_part else col_part
            query = query.lt(col, params[p_idx])
            p_idx += 1
        elif "!=" in c_norm:
            parts = c_norm.split("!=")
            col_part = parts[0].strip()
            col = col_part.split(".")[-1] if "." in col_part else col_part
            val_part = parts[1].strip()
            if val_part == "?" and p_idx < len(params):
                val = params[p_idx]
                p_idx += 1
            else:
                val = val_part.strip("'")
            query = query.neq(col, val)
        elif "=" in c_norm:
            parts = c_norm.split("=", 1)
            col_part = parts[0].strip()
            col = col_part.split(".")[-1] if "." in col_part else col_part
            val_part = parts[1].strip()
            if val_part == "?" and p_idx < len(params):
                val = params[p_idx]
                p_idx += 1
            elif val_part.startswith("'") and val_part.endswith("'"):
                val = val_part[1:-1]
            elif val_part.lower() in ("true", "false"):
                val = val_part.lower() == "true"
            else:
                try:
                    val = int(val_part)
                except ValueError:
                    try:
                        val = float(val_part)
                    except ValueError:
                        val = val_part.strip("'")
            query = query.eq(col, val)

    return query, p_idx


class SupabaseCursor:
    def __init__(self, client):
        self.client = client
        self.lastrowid: Optional[int] = None
        self.rowcount: int = 0
        self._rows: List[SupabaseRow] = []
        self._idx: int = 0

    def __iter__(self):
        return iter(self._rows)

    def fetchone(self) -> Optional[SupabaseRow]:
        if self._idx < len(self._rows):
            r = self._rows[self._idx]
            self._idx += 1
            return r
        return None

    def fetchall(self) -> List[SupabaseRow]:
        r = self._rows[self._idx:]
        self._idx = len(self._rows)
        return r

    def execute(self, sql: str, params: Optional[Union[tuple, list, dict]] = None) -> "SupabaseCursor":
        clean_sql = " ".join(sql.strip().split())
        self._rows = []
        self._idx = 0
        self.rowcount = 0

        p = list(params) if isinstance(params, (list, tuple)) else ([] if params is None else [params])

        # =========================================================================
        # 1. SPECIAL QUERIES: DASHBOARD, ANALYTICS & CONVERSION REQUESTS JOIN
        # =========================================================================
        # 1.1 Conversion requests with contacts join (dashboard list or single action)
        if "FROM conversion_requests r" in clean_sql and "JOIN contacts ct" in clean_sql:
            query = self.client.table("conversion_requests").select(
                "id, request_type, details, created_at, resolved_at, scheduled_at, status, user_id, contact_id"
            )
            where_part = clean_sql.split("WHERE", 1)[1] if "WHERE" in clean_sql else ""
            where_part = where_part.split("ORDER BY", 1)[0].strip()
            if re.search(r"\br\.id\s*=\s*\?", where_part, re.IGNORECASE):
                query = query.eq("id", p[0])
                if len(p) > 1:
                    query = query.eq("user_id", p[1])
            else:
                if p:
                    query = query.eq("user_id", p[0])
                statuses_match = re.search(
                    r"\br\.status\s+IN\s*\(([^)]*)\)", where_part, re.IGNORECASE
                )
                if statuses_match:
                    statuses = re.findall(r"'([^']+)'", statuses_match.group(1))
                    if statuses:
                        query = query.in_("status", statuses)
                else:
                    status_match = re.search(
                        r"\br\.status\s*=\s*'([^']+)'", where_part, re.IGNORECASE
                    )
                    if status_match:
                        query = query.eq("status", status_match.group(1))

            order_match = re.search(r"ORDER BY\s+(?:r\.)?(\w+)(?:\s+(ASC|DESC))?", clean_sql, re.IGNORECASE)
            order_column = order_match.group(1) if order_match else "created_at"
            order_desc = order_match is None or (order_match.group(2) or "ASC").upper() == "DESC"
            reqs = query.order(order_column, desc=order_desc).execute().data or []
            contact_ids = list({r["contact_id"] for r in reqs if r.get("contact_id")})
            contacts_map = {}
            if contact_ids:
                try:
                    c_data = self.client.table("contacts").select("id, name, contact_key").in_("id", contact_ids).execute().data or []
                    for c in c_data:
                        contacts_map[c["id"]] = c
                except Exception:
                    pass

            rows = []
            for r in reqs:
                ct = contacts_map.get(r.get("contact_id")) or {}
                rows.append(SupabaseRow({
                    "id": r["id"],
                    "request_type": r["request_type"],
                    "details": r["details"],
                    "created_at": r["created_at"],
                    "scheduled_at": r.get("scheduled_at"),
                    "status": r.get("status", "pending"),
                    "resolved_at": r.get("resolved_at"),
                    "contact_id": r["contact_id"],
                    "name": ct.get("name") or ct.get("contact_key") or "Cliente",
                    "contact_key": ct.get("contact_key", "")
                }))
            self._rows = rows
            self.rowcount = len(rows)
            return self

        # 1.2 Contacts list with last_message subquery (Otimizado em 2 queries únicas sem N+1)
        if "FROM contacts ct WHERE ct.user_id" in clean_sql and "last_message" in clean_sql:
            uid = p[0]
            contacts = self.client.table("contacts").select("*").eq("user_id", uid).execute().data or []
            contacts.sort(key=lambda x: x.get("last_message_at") or x.get("created_at") or "", reverse=True)

            contact_ids = [ct["id"] for ct in contacts if ct.get("id")]
            last_msgs_map = {}
            if contact_ids:
                try:
                    m_data = self.client.table("messages").select("contact_id, content, id").in_("contact_id", contact_ids).order("id", desc=True).limit(len(contact_ids) * 5).execute().data or []
                    for m in m_data:
                        cid = m.get("contact_id")
                        if cid not in last_msgs_map:
                            last_msgs_map[cid] = m.get("content")
                except Exception:
                    pass

            rows = []
            for ct in contacts:
                last_msg = last_msgs_map.get(ct["id"])
                row_dict = _format_row_for_app("contacts", ct)
                row_dict["last_message"] = last_msg
                rows.append(SupabaseRow(row_dict))
            self._rows = rows
            self.rowcount = len(rows)
            return self

        # 1.3 COUNT(*) queries (Dashboard & Analytics)
        if clean_sql.upper().startswith("SELECT COUNT(*)"):
            m_alias = re.search(r"SELECT COUNT\(\*\)\s+(?:AS\s+)?(\w+)\s+FROM\s+(\w+)", clean_sql, re.IGNORECASE)
            alias = m_alias.group(1) if m_alias else "n"
            table = m_alias.group(2) if m_alias else "contacts"

            if "created_at>=?" in clean_sql.replace(" ", "") and "created_at<?" in clean_sql.replace(" ", ""):
                uid, start_at, end_at = p[0], p[1], p[2]
                cnt = (
                    self.client.table(table)
                    .select("id", count="exact")
                    .eq("user_id", uid)
                    .gte("created_at", start_at)
                    .lt("created_at", end_at)
                    .execute()
                    .count
                    or 0
                )
                self._rows = [SupabaseRow({alias: cnt})]
                self.rowcount = 1
                return self

            # Count contacts today
            if "date(created_at)=date('now','localtime')" in clean_sql.replace(" ", ""):
                uid = p[0]
                today_start = datetime.now(timezone.utc).strftime("%Y-%m-%d 00:00:00")
                cnt = self.client.table("contacts").select("id", count="exact").eq("user_id", uid).gte("created_at", today_start).execute().count or 0
                self._rows = [SupabaseRow({alias: cnt})]
                self.rowcount = 1
                return self

            # Count contacts yesterday
            if "date('now','localtime','-1 day')" in clean_sql.replace(" ", ""):
                uid = p[0]
                now_utc = datetime.now(timezone.utc)
                yesterday = now_utc - timedelta(days=1)
                y_start = yesterday.strftime("%Y-%m-%d 00:00:00")
                y_end = now_utc.strftime("%Y-%m-%d 00:00:00")
                cnt = self.client.table("contacts").select("id", count="exact").eq("user_id", uid).gte("created_at", y_start).lt("created_at", y_end).execute().count or 0
                self._rows = [SupabaseRow({alias: cnt})]
                self.rowcount = 1
                return self

            # Count contacts by specific date (daily_acquisitions)
            if "date(created_at)=?" in clean_sql.replace(" ", ""):
                uid = p[0]
                day_str = p[1]
                day_start = f"{day_str} 00:00:00"
                next_day = (datetime.strptime(day_str, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d 00:00:00")
                cnt = self.client.table("contacts").select("id", count="exact").eq("user_id", uid).gte("created_at", day_start).lt("created_at", next_day).execute().count or 0
                self._rows = [SupabaseRow({alias: cnt})]
                self.rowcount = 1
                return self

            # General count with filters
            query = self.client.table(table).select("id", count="exact")
            if "WHERE" in clean_sql:
                where_part = clean_sql.split("WHERE", 1)[1]
                query, _ = _apply_where_conditions(query, where_part, p)
            res = query.execute()
            cnt = res.count or 0
            self._rows = [SupabaseRow({alias: cnt})]
            self.rowcount = 1
            return self

        # 1.4 SELECT DISTINCT user_id FROM email_integrations
        if "SELECT DISTINCT user_id FROM email_integrations" in clean_sql:
            res = self.client.table("email_integrations").select("user_id").eq("status", "connected").execute()
            seen = set()
            rows = []
            for item in res.data:
                uid = item["user_id"]
                if uid not in seen:
                    seen.add(uid)
                    rows.append(SupabaseRow({"user_id": uid}))
            self._rows = rows
            self.rowcount = len(rows)
            return self

        # 1.5 Recent history in incoming messages: id != last_insert_rowid()
        if "FROM messages" in clean_sql and "last_insert_rowid()" in clean_sql:
            cid, uid = p[0], p[1]
            query = self.client.table("messages").select("sender, content").eq("contact_id", cid).eq("user_id", uid).order("id", desc=True).limit(10)
            res = query.execute()
            self._rows = [SupabaseRow(r) for r in res.data]
            self.rowcount = len(self._rows)
            return self

        # =========================================================================
        # 2. GENERIC INSERT / UPSERT
        # =========================================================================
        if clean_sql.upper().startswith("INSERT"):
            m_ins = re.match(r"INSERT\s+(?:OR\s+REPLACE\s+INTO|OR\s+IGNORE\s+INTO|INTO)\s+(\w+)\s*\((.*?)\)\s*VALUES\s*\((.*?)\)", clean_sql, re.IGNORECASE)
            if not m_ins:
                raise ValueError(f"Não foi possível processar INSERT: {clean_sql}")
            table = m_ins.group(1)
            columns = [c.strip() for c in m_ins.group(2).split(",")]
            values_tokens = [v.strip() for v in m_ins.group(3).split(",")]

            insert_data: Dict[str, Any] = {}
            param_idx = 0
            for col, token in zip(columns, values_tokens):
                if token == "?":
                    val = p[param_idx]
                    param_idx += 1
                elif token.upper() in ("CURRENT_TIMESTAMP", "NOW()"):
                    val = datetime.now(timezone.utc).isoformat()
                elif token.startswith("'") and token.endswith("'"):
                    val = token[1:-1]
                else:
                    try:
                        val = int(token)
                    except ValueError:
                        val = token

                if col in ("mandatory_responses", "metadata", "conversation_history") and isinstance(val, str):
                    try:
                        val = json.loads(val)
                    except Exception:
                        val = [] if col == "conversation_history" else {}
                elif col in ("auto_reply_enabled", "webhook_subscribed", "phone_registered"):
                    val = bool(val)

                insert_data[col] = val

            is_ignore = "OR IGNORE" in clean_sql.upper()
            is_upsert = "OR REPLACE" in clean_sql.upper() or "ON CONFLICT" in clean_sql.upper()
            on_conflict_col = None
            if "ON CONFLICT" in clean_sql.upper():
                conf_m = re.search(r"ON\s+CONFLICT\s*\(\s*([^)]+)\s*\)", clean_sql, re.IGNORECASE)
                if conf_m:
                    on_conflict_col = ",".join(
                        col.strip() for col in conf_m.group(1).split(",") if col.strip()
                    )

            try:
                if is_upsert:
                    if on_conflict_col:
                        try:
                            res = self.client.table(table).upsert(insert_data, on_conflict=on_conflict_col).execute()
                        except TypeError:
                            res = self.client.table(table).upsert(insert_data).execute()
                    else:
                        res = self.client.table(table).upsert(insert_data).execute()
                else:
                    res = self.client.table(table).insert(insert_data).select("*").execute()
            except Exception as e:
                err_str = str(e)
                # Mantém o comportamento quando uma tabela opcional não existe.
                if "PGRST205" in err_str or "schema cache" in err_str.lower():
                    logger.warning(f"[SupabaseCursor] Tabela {table} ausente no Supabase; prosseguindo sem deduplicação persistida.")
                    self.lastrowid = 1
                    self.rowcount = 1
                    self._rows = []
                    return self

                # Se for coluna inexistente, remove e tenta de novo para compatibilidade.
                if "42703" in err_str or "does not exist" in err_str.lower():
                    col_m = re.search(r"column\s+[\w\.]+\.(\w+)\s+does not exist", err_str, re.IGNORECASE)
                    missing_col = col_m.group(1) if col_m else None
                    if missing_col and missing_col in insert_data:
                        logger.warning(f"[SupabaseCursor] Removendo coluna inexistente '{missing_col}' de {table} para compatibilidade.")
                        insert_data.pop(missing_col, None)
                        if is_upsert:
                            res = self.client.table(table).upsert(insert_data, on_conflict=on_conflict_col).execute() if on_conflict_col else self.client.table(table).upsert(insert_data).execute()
                        else:
                            res = self.client.table(table).insert(insert_data).select("*").execute()
                    else:
                        raise
                elif "duplicate key" in err_str or "23505" in err_str:
                    if is_ignore:
                        self.lastrowid = None
                        self.rowcount = 0
                        self._rows = []
                        return self
                    raise Exception(f"UNIQUE constraint failed: {err_str}") from e
                else:
                    logger.exception(f"[SupabaseCursor] Falha no insert em {table}")
                    raise

            if res.data and len(res.data) > 0:
                inserted_row = res.data[0]
                self.lastrowid = inserted_row.get("id")
                self._rows = [SupabaseRow(_format_row_for_app(table, inserted_row))]
                self.rowcount = 1
            else:
                if not is_upsert:
                    raise RuntimeError(f"Supabase não retornou o registro criado em {table}.")
                self.lastrowid = insert_data.get("id")
                self.rowcount = 1
            return self

        # =========================================================================
        # 3. GENERIC UPDATE
        # =========================================================================
        if clean_sql.upper().startswith("UPDATE"):
            m_up = re.match(r"UPDATE\s+(\w+)\s+SET\s+(.*?)(?:\s+WHERE\s+(.*))?$", clean_sql, re.IGNORECASE)
            if not m_up:
                raise ValueError(f"Não foi possível processar UPDATE: {clean_sql}")
            table = m_up.group(1)
            set_clause = m_up.group(2)
            where_clause = m_up.group(3)

            # Tokeniza o SET respeitando parênteses (evita partir em vírgulas dentro de COALESCE/funções)
            set_assignments: List[str] = []
            depth = 0
            current_tok = []
            for ch in set_clause:
                if ch == "(":
                    depth += 1
                    current_tok.append(ch)
                elif ch == ")":
                    depth -= 1
                    current_tok.append(ch)
                elif ch == "," and depth == 0:
                    set_assignments.append("".join(current_tok).strip())
                    current_tok = []
                else:
                    current_tok.append(ch)
            if current_tok:
                set_assignments.append("".join(current_tok).strip())

            update_data: Dict[str, Any] = {}
            param_idx = 0

            for assign in set_assignments:
                # Separa só no primeiro "=" fora de parênteses
                eq_pos = None
                depth2 = 0
                for i, ch in enumerate(assign):
                    if ch == "(":
                        depth2 += 1
                    elif ch == ")":
                        depth2 -= 1
                    elif ch == "=" and depth2 == 0:
                        eq_pos = i
                        break
                if eq_pos is None:
                    continue
                col = assign[:eq_pos].strip()
                val_token = assign[eq_pos + 1:].strip()

                # COALESCE(?, col) → usa o parâmetro se não for None, senão salta (não sobrescreve)
                coalesce_m = re.match(r"COALESCE\s*\(\s*\?\s*,\s*[\w.]+\s*\)", val_token, re.IGNORECASE)
                if coalesce_m:
                    val = p[param_idx]
                    param_idx += 1
                    if val is None:
                        # COALESCE com NULL: não inclui no update (preserva valor actual)
                        continue
                elif val_token == "?":
                    val = p[param_idx]
                    param_idx += 1
                elif val_token.upper() == "NULL":
                    val = None
                elif val_token.upper() in ("CURRENT_TIMESTAMP", "NOW()"):
                    val = datetime.now(timezone.utc).isoformat()
                elif val_token.startswith("'") and val_token.endswith("'"):
                    val = val_token[1:-1]
                else:
                    try:
                        val = int(val_token)
                    except ValueError:
                        val = val_token

                if col in ("mandatory_responses", "metadata", "conversation_history") and isinstance(val, str):
                    try:
                        val = json.loads(val)
                    except Exception:
                        val = [] if col == "conversation_history" else {}
                elif col in ("auto_reply_enabled", "webhook_subscribed", "phone_registered"):
                    val = bool(val)

                update_data[col] = val

            if "token_version" in update_data:
                try:
                    update_data["token_version"] = int(update_data["token_version"])
                except (ValueError, TypeError):
                    update_data["token_version"] = 1

            query = self.client.table(table).update(update_data)
            if where_clause:
                query, _ = _apply_where_conditions(query, where_clause, p, param_idx)

            try:
                res = query.select("*").execute()
            except Exception as ex:
                err_s = str(ex)
                if ("42703" in err_s or "does not exist" in err_s.lower()) and any(col in update_data for col in ("token_version", "agent_adopted_style")):
                    cleaned_data = {k: v for k, v in update_data.items() if k not in ("token_version", "agent_adopted_style")}
                    if cleaned_data:
                        query2 = self.client.table(table).update(cleaned_data)
                        if where_clause:
                            query2, _ = _apply_where_conditions(query2, where_clause, p, param_idx)
                        res = query2.select("*").execute()
                    else:
                        self.rowcount = 1
                        return self
                else:
                    raise
            self.rowcount = len(res.data or [])
            return self

        # =========================================================================
        # 4. GENERIC DELETE
        # =========================================================================
        if clean_sql.upper().startswith("DELETE FROM"):
            m_del = re.match(r"DELETE\s+FROM\s+(\w+)(?:\s+WHERE\s+(.*))?$", clean_sql, re.IGNORECASE)
            if not m_del:
                raise ValueError(f"Não foi possível processar DELETE: {clean_sql}")
            table = m_del.group(1)
            where_clause = m_del.group(2)

            query = self.client.table(table).delete()
            if where_clause:
                query, _ = _apply_where_conditions(query, where_clause, p, 0)

            try:
                res = query.select("*").execute()
            except Exception as e:
                err_str = str(e)
                if "PGRST205" in err_str or "schema cache" in err_str.lower():
                    logger.warning(f"[SupabaseCursor] Tabela {table} ausente no Supabase; DELETE ignorado.")
                    self.rowcount = 0
                    return self
                raise
            self.rowcount = len(res.data or [])
            return self

        # =========================================================================
        # 5. GENERIC SELECT
        # =========================================================================
        if clean_sql.upper().startswith("SELECT"):
            m_sel = re.match(
                r"SELECT\s+(.*?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.*?))?(?:\s+ORDER\s+BY\s+(.*?))?(?:\s+LIMIT\s+(\d+))?$",
                clean_sql,
                re.IGNORECASE
            )
            if m_sel:
                cols_str = m_sel.group(1).strip()
                table = m_sel.group(2).strip()
                where_clause = m_sel.group(3)
                order_clause = m_sel.group(4)
                limit_clause = m_sel.group(5)

                query = self.client.table(table).select("*" if cols_str == "*" else cols_str)

                if where_clause:
                    query, _ = _apply_where_conditions(query, where_clause, p, 0)

                if order_clause:
                    order_parts = order_clause.strip().split()
                    col_order = order_parts[0].strip()
                    desc = len(order_parts) > 1 and order_parts[1].upper() == "DESC"
                    query = query.order(col_order, desc=desc)

                if limit_clause:
                    query = query.limit(int(limit_clause))

                try:
                    res = query.execute()
                except Exception as ex:
                    err_s = str(ex)
                    if ("42703" in err_s or "does not exist" in err_s.lower()) and cols_str != "*":
                        logger.warning(f"[SupabaseCursor] Coluna ausente em {table} ({err_s}). Tentando fallback select('*').")
                        query_fallback = self.client.table(table).select("*")
                        if where_clause:
                            query_fallback, _ = _apply_where_conditions(query_fallback, where_clause, p, 0)
                        if order_clause:
                            query_fallback = query_fallback.order(col_order, desc=desc)
                        if limit_clause:
                            query_fallback = query_fallback.limit(int(limit_clause))
                        res = query_fallback.execute()
                        # Garante que colunas solicitadas existam no dicionário retornado
                        requested_cols = [c.strip() for c in cols_str.split(",") if c.strip()]
                        for item in (res.data or []):
                            for c in requested_cols:
                                if c not in item:
                                    item[c] = 1 if c == "token_version" else ("{}" if c == "mandatory_responses" else "")
                    elif "PGRST205" in err_s or "schema cache" in err_s.lower():
                        logger.warning(f"[SupabaseCursor] Tabela {table} ausente no Supabase.")
                        self._rows = []
                        self.rowcount = 0
                        return self
                    else:
                        raise

                rows = [_format_row_for_app(table, r) for r in res.data]
                self._rows = [SupabaseRow(r) for r in rows]
                self.rowcount = len(self._rows)
                return self

        query_upper = clean_sql.strip().upper()
        is_write_op = any(query_upper.startswith(op) for op in ("INSERT", "UPDATE", "DELETE", "REPLACE"))
        if is_write_op:
            logger.error(f"[SupabaseCursor] Operação de escrita NÃO MAPEADA — risco de perda de dados: {clean_sql}")
            raise RuntimeError(f"[SupabaseAdapter] Operação de escrita não mapeada: {clean_sql[:120]}")

        logger.warning(f"[SupabaseCursor] Consulta não mapeada diretamente: {clean_sql}")
        return self


class SupabaseConnection:
    """Conexão Supabase compatível com o context manager (with connect() as c:)."""
    def __init__(self):
        self.client = get_supabase_client()
        if not self.client:
            raise RuntimeError("Supabase não configurado ou credenciais inválidas.")

    def cursor(self) -> SupabaseCursor:
        return SupabaseCursor(self.client)

    def execute(self, sql: str, params: Optional[Union[tuple, list, dict]] = None) -> SupabaseCursor:
        cur = self.cursor()
        return cur.execute(sql, params)

    def commit(self):
        pass

    def rollback(self):
        pass

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        pass
