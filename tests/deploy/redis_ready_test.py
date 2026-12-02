import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]

class RedisRetirementTest(unittest.TestCase):
    def run_retirement(self, fragment, description):
        source = (ROOT / 'ops/retire-redis.sh').read_text()
        mock = """systemctl() {
  case "$*" in
    *FragmentPath*) printf '%s' "$FRAGMENT";;
    *Description*) printf '%s' "$DESCRIPTION";;
    *) printf '%s\\n' "$*";;
  esac
}
"""
        return subprocess.run(['bash', '-c', mock + source], env={
            'PATH': '/usr/bin:/bin', 'FRAGMENT': fragment, 'DESCRIPTION': description,
        }, capture_output=True, text=True)

    def test_only_dedicated_unit_is_stopped(self):
        result = self.run_retirement('/etc/systemd/system/stream-panel-cache.service', 'Stream Panel derived data cache')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'disable --now stream-panel-cache.service')

    def test_missing_or_unrecognized_unit_is_left_alone(self):
        for fragment, description in [
            ('', ''),
            ('/usr/lib/systemd/system/redis.service', 'Redis'),
            ('/etc/systemd/system/stream-panel-cache.service', 'Other service'),
        ]:
            result = self.run_retirement(fragment, description)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('disable --now', result.stdout)
