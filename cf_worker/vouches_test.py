"""Offline graph invariants on synthetic numbers. Run with uv run --script."""
from pathlib import Path
import sqlite3
import subprocess
import unittest

HERE = Path(__file__).parent


class Migration(unittest.TestCase):
    def test_cutover(self):
        # The exact schema before this change, with synthetic data only.
        before = subprocess.check_output(["git", "show", "f665452:cf_worker/schema.sql"], cwd=HERE, text=True)
        cutover = (HERE / "migrations/2026-12-18-vouches.sql").read_text()
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("PRAGMA foreign_keys=ON;\n" + before)
        db.executescript("""
          INSERT INTO invite_codes(code_words) VALUES ('legacy');
          INSERT INTO users(id, identity_hash, home_phone, registered_at, invite_code)
          VALUES (1,'guest','+12025550101',1,'legacy'), (2,'operator','+12025550102',1,'legacy');
          INSERT INTO sandbox_assignments(user_id,provider_id,provisioning_started_at) VALUES(2,'existing',1);
          INSERT INTO spend(ts, component, usd) VALUES(1,'baseline',15);
          INSERT INTO voice_calls(call_sid,phone_number,status,started_at,last_activity_at,ended_at,trace_id,span_id,user_id)
          VALUES ('legacy-call','+12025550101','completed',1,2,3,'trace','span',1),
                 ('root-call','+12025550102','completed',1,2,3,'trace2','span2',2);
          INSERT INTO call_activity(call_sid,ts,source,direction,event,detail)
          VALUES ('legacy-call',1,'voice','internal','test','{"text":"preserve"}');
          CREATE TABLE cutover_root(phone TEXT NOT NULL);
          INSERT INTO cutover_root VALUES('+12025550102');
          CREATE TABLE cutover_retired(user_id INTEGER PRIMARY KEY,identity_hash TEXT,provider_id TEXT UNIQUE);
          INSERT INTO cutover_retired VALUES(2,'operator','existing');
        """)
        for change in ("DELETE FROM cutover_root", "UPDATE cutover_root SET phone='unknown'",
                       "INSERT INTO cutover_root VALUES('+12025550101')",
                       "DELETE FROM cutover_retired",
                       "UPDATE cutover_retired SET provider_id='other'",
                       "UPDATE cutover_retired SET identity_hash='other'",
                       "INSERT INTO sandbox_assignments(user_id,state,provisioning_started_at) VALUES(1,'provisioning',1)",
                       "INSERT INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at) VALUES('queued',1,1,1)",
                       "INSERT INTO sandbox_assignments(user_id,provider_id,provisioning_started_at) VALUES(1,'other',1)"):
            with self.subTest(change=change), self.assertRaises(sqlite3.IntegrityError):
                db.executescript(f"BEGIN;\n{change};\n" + cutover)
            db.rollback()
        db.executescript("""
          INSERT INTO sandbox_assignments(user_id,provider_id,provisioning_started_at) VALUES(1,'other',1);
          INSERT INTO cutover_retired VALUES(1,'guest','other');
          INSERT INTO users(id,identity_hash,registered_at,invite_code) VALUES(3,'missing',1,'legacy');
          INSERT INTO sandbox_assignments(user_id,state,provisioning_started_at) VALUES(3,'missing',1);
        """)
        db.executescript("BEGIN;\n" + cutover + "\nCOMMIT;")
        self.assertEqual(db.execute("SELECT trace_id,span_id FROM voice_calls ORDER BY call_sid").fetchall(),
                         [('trace','span'), ('trace2','span2')])
        self.assertEqual(db.execute("SELECT call_sid FROM diagnostic_calls").fetchall(), [])
        self.assertEqual(db.execute("SELECT count(*) FROM archived_users").fetchone(), (3,))
        self.assertEqual(db.execute("SELECT json_extract(detail,'$.text') FROM call_activity").fetchone(), ('preserve',))
        self.assertFalse(db.execute("SELECT id FROM users WHERE reaped_at IS NOT NULL AND forgotten_at IS NULL "
                                    "AND id NOT IN (SELECT id FROM archived_users)").fetchall())
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(db.execute("SELECT home_phone,length(identity_hash) FROM active_users").fetchall(),
                         [("+12025550102", 64)])
        self.assertEqual(db.execute("SELECT count(*) FROM sandbox_assignments").fetchone(), (0,))
        self.assertEqual(db.execute("SELECT count(*) FROM sandbox_deletions WHERE deleted_at IS NOT NULL").fetchone(), (2,))
        self.assertEqual(db.execute("SELECT sum(usd) FROM spend").fetchone(), (15,))
        self.assertIsNone(db.execute("SELECT home_phone FROM users WHERE id=1").fetchone()[0])
        self.assertEqual(db.execute("SELECT count(*) FROM vouches").fetchone(), (0,))


class Access(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript((HERE / "schema.sql").read_text())
        for i in range(1, 6):
            self.db.execute("""INSERT INTO users(id, identity_hash, home_phone, registered_at)
                               VALUES (?, ?, ?, 0)""", (i, f"{i:064x}", f"+1202555010{i}"))
        self.assertEqual(self.active(), set())
        self.db.execute("INSERT INTO access_root VALUES (1, 3)")

    def active(self):
        return {row[0] for row in self.db.execute("SELECT id FROM active_users")}

    def grant(self, sponsor, recipient):
        self.db.execute("INSERT INTO vouches(sponsor_id,recipient_id) VALUES (?,?)", (sponsor, recipient))

    def test_root(self):
        for sql in ["DELETE FROM access_root", "UPDATE access_root SET user_id=2",
                    "INSERT OR REPLACE INTO access_root VALUES (1, 2)",
                    "INSERT OR REPLACE INTO users(id,identity_hash,registered_at) VALUES(3,'changed',0)",
                    "UPDATE users SET home_phone=NULL WHERE id=3",
                    "UPDATE users SET reaped_at=42 WHERE id=3"]:
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(sql)
        self.assertEqual(self.active(), {3})

    def test_multiple_paths_and_cycle(self):
        for edge in [(3, 1), (3, 2), (1, 4), (2, 4), (4, 1), (4, 5)]:
            self.grant(*edge)
        self.db.execute("DELETE FROM vouches WHERE sponsor_id=3 AND recipient_id=1")
        self.assertEqual(self.active(), {1, 2, 3, 4, 5})
        self.db.execute("DELETE FROM vouches WHERE sponsor_id=2 AND recipient_id=4")
        self.assertEqual(self.active(), {2, 3})
        for edge in [(1, 2), (2, 3), (2, 2)]:
            with self.assertRaises(sqlite3.IntegrityError):
                self.grant(*edge)


if __name__ == "__main__":
    unittest.main()
