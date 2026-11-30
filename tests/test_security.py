import unittest

from src.security import (
    SECURITY_HEADERS,
    SESSION_COOKIE_NAME,
    SlidingWindowRateLimiter,
    constant_time_equals,
    generate_token,
    hash_password,
    hash_token,
    mask_pii,
    mask_pii_in_tables,
    session_cookie_name,
    validate_password_policy,
    verify_password,
)


class SecurityTests(unittest.TestCase):
    def test_password_policy_requires_12_chars_and_allows_long_special(self):
        with self.assertRaises(ValueError):
            validate_password_policy("")
        with self.assertRaises(ValueError):
            validate_password_policy("short12345!")
        validate_password_policy("a" * 12)
        validate_password_policy("x!@# " * 40)  # 200 chars allowed
        validate_password_policy("pässwörd-🔐-" * 15)

    def test_argon2_hash_and_verify(self):
        h = hash_password("correct-horse-battery-staple!")
        self.assertTrue(h.startswith("$argon2id$"))
        self.assertTrue(verify_password(h, "correct-horse-battery-staple!"))
        self.assertFalse(verify_password(h, "wrong-password-12345"))
        self.assertFalse(verify_password("not-a-valid-hash", "correct-horse-battery-staple!"))
        self.assertFalse(verify_password("", "correct-horse-battery-staple!"))

        long_pw = "a" * 140 + "Z"
        long_hash = hash_password(long_pw)
        self.assertTrue(verify_password(long_hash, long_pw))
        self.assertFalse(verify_password(long_hash, "a" * 140 + "X"))

    def test_token_generation_hashing_and_constant_time_equals(self):
        t1 = generate_token()
        t2 = generate_token()
        self.assertNotEqual(t1, t2)
        self.assertGreaterEqual(len(t1), 40)

        digest = hash_token(t1)
        self.assertEqual(len(digest), 64)
        self.assertEqual(digest, hash_token(t1))
        self.assertNotEqual(digest, t1)
        self.assertNotEqual(digest, hash_token(t2))

        self.assertTrue(constant_time_equals("abc123", "abc123"))
        self.assertFalse(constant_time_equals("abc123", "abc124"))
        self.assertTrue(constant_time_equals("päss", "päss"))
        self.assertFalse(constant_time_equals("päss", "pass"))

    def test_mask_pii_masks_ssn_and_account_numbers_but_keeps_dollars_and_dates(self):
        sample = "SSN: 123-45-6789 Acct 987654321012 Date 2026-04-15 Gross $12,345.67"
        masked = mask_pii(sample)
        self.assertNotIn("123-45-6789", masked)
        self.assertIn("***-**-6789", masked)
        self.assertNotIn("987654321012", masked)
        self.assertIn("****1012", masked)
        self.assertIn("2026-04-15", masked)
        self.assertIn("$12,345.67", masked)

    def test_mask_pii_handles_spaced_ssn_grouped_accounts_and_preserves_numbers(self):
        sample = (
            "SSN2 987 65 4321 | Card 1234-5678-9012-3456 | "
            "Acct 1234 5678 9012 | Routing 021000021. | "
            "Pair 123456-789012 | "
            "Date 04/15/2026 | Date2 04-15-2026 | Span 2025-2026 | Years 2025 2026 | "
            "Amt 12345.67 | BigAmt $1,234,567.89 | DecAmt 12345678.90 | "
            "Zip 94105 | Zip4 94105-1234 | Short 1234567"
        )
        masked = mask_pii(sample)
        self.assertIn("***-**-4321", masked)
        self.assertIn("****3456", masked)
        self.assertIn("****9012", masked)
        self.assertIn("****0021.", masked)
        self.assertNotIn("987 65 4321", masked)
        self.assertNotIn("1234-5678-9012-3456", masked)
        self.assertNotIn("1234 5678 9012", masked)
        self.assertNotIn("021000021", masked)
        self.assertNotIn("123456-789012", masked)

        for preserved in (
            "04/15/2026",
            "04-15-2026",
            "2025-2026",
            "2025 2026",
            "12345.67",
            "$1,234,567.89",
            "12345678.90",
            "94105",
            "94105-1234",
            "1234567",
        ):
            self.assertIn(preserved, masked)

        self.assertEqual(mask_pii(masked), masked)
        self.assertEqual(mask_pii("$12345678"), "$12345678")
        self.assertEqual(mask_pii("12345678901234567"), "12345678901234567")
        self.assertEqual(mask_pii(""), "")

    def test_mask_pii_in_tables_preserves_structure_and_none_cells(self):
        tables = [
            [
                ["SSN", "Account", "Wages", None],
                ["123-45-6789", "987654321012", "$12,345.67", None],
            ]
        ]
        masked = mask_pii_in_tables(tables)
        self.assertEqual(
            masked,
            [
                [
                    ["SSN", "Account", "Wages", None],
                    ["***-**-6789", "****1012", "$12,345.67", None],
                ]
            ],
        )
        self.assertEqual(tables[0][1][0], "123-45-6789")

    def test_rate_limiter_enforces_window_and_recovers(self):
        rl = SlidingWindowRateLimiter(max_requests=2, window_seconds=60)
        self.assertTrue(rl.allow("10.0.0.1", now=100.0))
        self.assertTrue(rl.allow("10.0.0.1", now=110.0))
        self.assertFalse(rl.allow("10.0.0.1", now=120.0))
        self.assertTrue(rl.allow("10.0.0.2", now=120.0))
        self.assertTrue(rl.allow("10.0.0.1", now=160.0))
        self.assertFalse(rl.allow("10.0.0.1", now=161.0))
        self.assertTrue(rl.allow("10.0.0.1", now=170.0))

        with self.assertRaises(ValueError):
            SlidingWindowRateLimiter(max_requests=0, window_seconds=60)
        with self.assertRaises(ValueError):
            SlidingWindowRateLimiter(max_requests=2, window_seconds=0)

    def test_security_headers_and_session_cookie_name(self):
        self.assertEqual(SESSION_COOKIE_NAME, "__Host-w2fu_session")
        self.assertEqual(session_cookie_name(True), "__Host-w2fu_session")
        self.assertEqual(session_cookie_name(False), "w2fu_session")
        self.assertEqual(
            SECURITY_HEADERS["Content-Security-Policy"],
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; "
            "base-uri 'self'; form-action 'self'",
        )
        self.assertEqual(SECURITY_HEADERS["X-Frame-Options"], "DENY")
        self.assertEqual(SECURITY_HEADERS["X-Content-Type-Options"], "nosniff")
        self.assertEqual(SECURITY_HEADERS["Referrer-Policy"], "no-referrer")
        self.assertEqual(
            SECURITY_HEADERS["Strict-Transport-Security"],
            "max-age=31536000; includeSubDomains",
        )
        self.assertEqual(
            SECURITY_HEADERS["Permissions-Policy"],
            "camera=(), microphone=(), geolocation=()",
        )


if __name__ == "__main__":
    unittest.main()
