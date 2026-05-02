"""
Add newly labelled (accepted) poles to the expert review pool.
Safe to run anytime — only adds new poles, never modifies existing ones.

Usage:
    python3 update_expert_pool.py
"""
import psycopg2
from config import get_db_config


def main():
    conn = psycopg2.connect(**get_db_config())
    conn.autocommit = True
    cur = conn.cursor()

    cur.execute("SELECT count(*) FROM expert_review_pool_v7")
    before = cur.fetchone()[0]

    cur.execute("""
        INSERT INTO expert_review_pool_v7
            (pole_id, original_labeller_id, original_pole_type, original_pole_material)
        SELECT a.pole_id, a.labeller_id, a.pole_type, a.pole_material
        FROM pole_annotations_v7 a
        WHERE a.status = 'accepted'
          AND a.pole_id NOT IN (SELECT pole_id FROM expert_review_pool_v7)
        ON CONFLICT (pole_id) DO NOTHING
    """)
    added = cur.rowcount

    cur.execute("SELECT count(*) FROM expert_review_pool_v7")
    after = cur.fetchone()[0]

    cur.execute("""
        SELECT count(DISTINCT pole_id) FROM expert_annotations_v7
        WHERE status IN ('accepted', 'rejected')
    """)
    reviewed = cur.fetchone()[0]

    print(f"Expert pool before: {before}")
    print(f"New poles added:    {added}")
    print(f"Expert pool after:  {after}")
    print(f"Already reviewed:   {reviewed}")
    print(f"Available for experts: {after - reviewed}")

    cur.close()
    conn.close()


if __name__ == "__main__":
    main()
