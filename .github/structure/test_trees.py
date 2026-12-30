import unittest

from trees import measure


def metrics(path, source):
    return {name: (line, values) for name, line, values in measure(path, source.encode())}


class TreeMetricsTests(unittest.TestCase):
    def test_callback_and_recovered_syntax(self):
        found = metrics('app.js', 'items.map(x => x ? 1 : 0);')
        self.assertEqual(found['<callback>'][1]['complexity'], 2)
        with self.assertWarnsRegex(RuntimeWarning, 'app.js'):
            metrics('app.js', 'function incomplete( {')

    def test_typescript_arrow_class_and_nested_functions(self):
        found = metrics('example.ts', '''class Example {
  private run(x: boolean) {
    const inner = () => { if (x) return 1; };
    return inner();
  }
}
const arrow = (x: boolean) => x ? 1 : 0;''')
        self.assertEqual(found['Example'], (1, {'class_lines': 6, 'methods': 1}))
        self.assertEqual(found['Example.run'], (2, {'function_lines': 4, 'complexity': 1, 'nesting': 0}))
        self.assertEqual(found['Example.run.inner'][1]['complexity'], 2)
        self.assertEqual(found['arrow'][1]['complexity'], 2)

    def test_javascript_module_extensions(self):
        for ext in ('js', 'jsx', 'mjs', 'cjs'):
            with self.subTest(ext=ext):
                found = metrics('example.' + ext, 'const f = () => { if (true) return 1; };')
                self.assertEqual(found['f'][1], {'function_lines': 1, 'complexity': 2, 'nesting': 1})

    def test_svelte_script_offsets_and_ignores_markup(self):
        found = metrics('Example.svelte', '''<h1>if</h1>
<script lang="ts">
  function run(x: boolean) {
    if (x) return 1;
  }
</script>
<p>for</p>''')
        self.assertEqual(found['run'], (3, {'function_lines': 3, 'complexity': 2, 'nesting': 1}))
