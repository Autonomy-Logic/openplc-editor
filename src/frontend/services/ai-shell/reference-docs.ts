/**
 * The reference files that describe this editor build's own text forms. Every example here is written through the
 * shell, read back and compiled by the tests, so a change to a grammar that breaks one fails the build.
 */

/** A complete POU file: what `cat` shows and what a write must look like. */
export interface PouExample {
  title: string
  /** The folder under /project/pous and the POU's name. */
  folder: 'programs' | 'function-blocks' | 'functions'
  name: string
  language: 'ld' | 'fbd' | 'st'
  text: string
}

const program = (name: string, declarations: string[], body: string[]): string =>
  [
    `PROGRAM ${name}`,
    '  VAR',
    ...declarations.map((line) => `    ${line}`),
    '  END_VAR',
    '',
    ...body,
    'END_PROGRAM',
    '',
  ].join('\n')

export const LADDER_EXAMPLES: PouExample[] = [
  {
    title: 'Start and stop with a seal-in contact',
    folder: 'programs',
    name: 'MotorControl',
    language: 'ld',
    text: program(
      'MotorControl',
      ['Start : BOOL;', 'Stop : BOOL;', 'Motor : BOOL;'],
      ['RUNG seal "start, stop and seal-in"', '  (Start | Motor) & !Stop -> Motor;'],
    ),
  },
  {
    title: 'Edges, set and reset coils, two coils on one rung',
    folder: 'programs',
    name: 'Latches',
    language: 'ld',
    text: program(
      'Latches',
      ['Button : BOOL;', 'Fault : BOOL;', 'Ack : BOOL;', 'Alarm : BOOL;', 'Horn : BOOL;'],
      [
        'RUNG raise',
        '  /Fault -> +Alarm;',
        'RUNG clear',
        '  \\Ack & !Fault -> -Alarm;',
        'RUNG horn',
        '  Alarm & Button & (-> Horn | -> !Ack);',
      ],
    ),
  },
  {
    title: 'Timer and counter blocks; a network of contacts on the R pin; an output pin to a variable',
    folder: 'programs',
    name: 'Batch',
    language: 'ld',
    text: program(
      'Batch',
      [
        'Run : BOOL;',
        'Part : BOOL;',
        'Reset : BOOL;',
        'Clear : BOOL;',
        'Full : BOOL;',
        'Count : INT;',
        'Delay : TON;',
        'Parts : CTU;',
      ],
      [
        'RUNG delay "run for two seconds before counting"',
        '  Run & Delay:TON(PT := T#2s) -> Full;',
        'RUNG count',
        '  Part & Parts:CTU(R := {(Reset | Clear)}, PV := 10, CV => Count) -> Full;',
      ],
    ),
  },
  {
    title: 'A function with execution control (EN) on a rung',
    folder: 'programs',
    name: 'AddOffset',
    language: 'ld',
    text: program(
      'AddOffset',
      ['Enable : BOOL;', 'Raw : INT;', 'Offset : INT;', 'Value : INT;', 'Done : BOOL;'],
      ['RUNG add', '  Enable & ADD(EN, IN1 := Raw, IN2 := Offset, OUT => Value) -> Done;'],
    ),
  },
]

export const FBD_EXAMPLES: PouExample[] = [
  {
    title: 'A timer feeding a counter, two outputs',
    folder: 'programs',
    name: 'Filler',
    language: 'fbd',
    text: program(
      'Filler',
      ['Start : BOOL;', 'Reset : BOOL;', 'Lamp : BOOL;', 'Count : INT;', 'T0 : TON;', 'C0 : CTU;'],
      [
        '@t0 = T0:TON(IN := Start, PT := T#2s)',
        '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 5)',
        '@lamp = OUT Lamp := @c0.Q',
        '@count = OUT Count := @c0.CV',
      ],
    ),
  },
  {
    title: 'Functions chained by their outputs, a literal input',
    folder: 'programs',
    name: 'Average',
    language: 'fbd',
    text: program(
      'Average',
      ['A : INT;', 'B : INT;', 'Mean : INT;'],
      ['@sum = ADD(IN1 := A, IN2 := B)', '@half = DIV(IN1 := @sum.OUT, IN2 := 2)', '@out = OUT Mean := @half.OUT'],
    ),
  },
]

/** The project the unit test example runs against, and the test file itself. */
export const UNIT_TEST_EXAMPLE = {
  pou: {
    title: 'The block under test',
    folder: 'function-blocks',
    name: 'Debounce',
    language: 'st',
    text: [
      'FUNCTION_BLOCK Debounce',
      '  VAR_INPUT',
      '    Raw : BOOL;',
      '    Hold : TIME;',
      '  END_VAR',
      '  VAR_OUTPUT',
      '    Stable : BOOL;',
      '  END_VAR',
      '  VAR',
      '    Timer : TON;',
      '  END_VAR',
      '',
      'Timer(IN := Raw, PT := Hold);',
      'Stable := Timer.Q;',
      '',
      'END_FUNCTION_BLOCK',
      '',
    ].join('\n'),
  } satisfies PouExample,
  fileName: 'debounce.st',
  test: [
    "TEST 'stays off until the input has held'",
    '  VAR',
    '    uut : Debounce;',
    '  END_VAR',
    '  uut(Raw := TRUE, Hold := T#100ms);',
    '  ASSERT_FALSE(uut.Stable);',
    '  ADVANCE_TIME(T#100ms);',
    '  uut(Raw := TRUE, Hold := T#100ms);',
    '  ASSERT_TRUE(uut.Stable);',
    'END_TEST',
    '',
    "TEST 'drops as soon as the input drops'",
    '  VAR',
    '    uut : Debounce;',
    '  END_VAR',
    '  uut(Raw := TRUE, Hold := T#0ms);',
    '  uut(Raw := FALSE, Hold := T#0ms);',
    '  ASSERT_FALSE(uut.Stable);',
    'END_TEST',
    '',
  ].join('\n'),
}

/** Where the example's file is in the shell: the extension is the POU's language. */
export const examplePath = (example: PouExample): string =>
  `/project/pous/${example.folder}/${example.name}.${example.language}`

const fenced = (text: string): string[] => ['```', text.trimEnd(), '```', '']

const examples = (list: PouExample[]): string[] =>
  list.flatMap((example) => [`### ${example.title}`, '', `\`${examplePath(example)}\``, '', ...fenced(example.text)])

export function ladderReference(): string {
  return [
    '# Ladder as text',
    '',
    'A Ladder POU is one file, `/project/pous/<folder>/<name>.ld`: its declarations, then its rungs. Create it with',
    '`openplc pou create <name> --type program --language ld`, then write the file. The editor draws the diagram.',
    '',
    '## Form',
    '',
    ...fenced(['RUNG <id> ["comment"]', '  <logic> -> <coil>;'].join('\n')),
    '- A rung has an id (a word, unique in the POU), an optional comment in double quotes, and one statement ending in `;`.',
    '- `&` is series, `|` is parallel, parentheses group. A parallel group is always in parentheses.',
    '- Contacts: `X` normally open, `!X` normally closed, `/X` rising edge, `\\X` falling edge.',
    '- Coils: `-> X`, `-> !X` negated, `-> /X` rising edge, `-> \\X` falling edge, `-> +X` set, `-> -X` reset.',
    '- Several coils: in parallel `& (-> A | -> B)`, in a row `-> A -> B`.',
    '- Function block: `Instance:Type(PIN := value, PIN => variable)`. The instance is declared in the VAR section.',
    '- Function: `Type(PIN := value, OUT => variable)`. A bare `EN` in the pin list turns on execution control.',
    '- With `EN` false the block does not run that scan: a function block keeps its outputs, and a variable fed by the',
    "  block's output is not written and keeps its value. `openplc pou st <name>` prints the Structured Text the",
    '  compiler generates from the diagram: read it when the order or the gating of a write matters.',
    '- The first BOOL input of a block is fed by the rung, so it is not written; the first BOOL output feeds what follows.',
    '- A pin value is a variable or a literal. A network of contacts on a BOOL input pin goes in braces:',
    '  `R := {(Reset | Clear)}`. A network of coils on a BOOL output pin: `QD => {-> Empty}`.',
    '- An expression is not a pin value: `R := !Reset` is refused; write `R := {!Reset}`.',
    '- Text between back-ticks is carried as it is. It is how the file shows what was typed in the editor and is not',
    '  a variable or a literal: an expression on a pin (``R := `NOT(Manual)` ``), a name with a space',
    '  (`` `Start Button` ``), or an element with no variable yet (` `` `). Keep it as you read it, or replace it with',
    '  a variable; write `` \\` `` and `\\\\` for a back-tick and a backslash inside it. For new logic use contacts and',
    '  networks, not back-ticks.',
    '',
    '## Rules',
    '',
    '- Every variable and instance a rung uses is declared in the POU, or is a global the POU declares as VAR_EXTERNAL.',
    '- To change a rung, edit its line and keep its id: the diagram keeps its layout. A new id is a new rung.',
    '- `RUNG <id> READONLY` marks a rung this form cannot express, such as one with an element wired to nothing.',
    '  A `(* READONLY: reason *)` comment says why, and the next comment is the Structured Text the compiler',
    '  generates for it. Leave the rung as it is, or replace the whole rung with a writable one.',
    '- A block whose type was deleted, or drawn with pins its type no longer has, is shown with the pins it is drawn',
    '  with. When its rung is rewritten, a pin the type no longer has is refused by name: remove that pin.',
    '- A write the editor refuses says the line and column. Read the message, fix that line, write again.',
    '',
    '## Examples',
    '',
    ...examples(LADDER_EXAMPLES),
  ].join('\n')
}

export function fbdReference(): string {
  return [
    '# Function Block Diagram as text',
    '',
    'An FBD POU is one file, `/project/pous/<folder>/<name>.fbd`: its declarations, then one line per element. Create it with',
    '`openplc pou create <name> --type program --language fbd`, then write the file. The editor draws the diagram.',
    '',
    '## Form',
    '',
    ...fenced(
      [
        '@b1 = T0:TON(IN := Start, PT := T#5s)',
        '@b2 = ADD(IN1 := @b1.ET, IN2 := 10, EN := Run)',
        '@o1 = OUT Motor := @b1.Q ORDER 2',
        '@k1 = CONNECTOR done := @b1.Q',
        '@n1 = CONTINUATION done',
        '@c1 = COMMENT "free text"',
      ].join('\n'),
    ),
    '- Every element has an id, `@name`, unique in the POU.',
    '- Function block: `@id = Instance:Type(PIN := source, ...)`. Function: `@id = Type(PIN := source, ...)`.',
    '- A source is `@id.PIN` (an output of a block; the output of a function is `OUT`), or a variable or literal.',
    '- `@id = OUT Variable := source` writes a variable. `@id = IN expression` is an input box of its own.',
    '  `@id = INOUT Variable := source` is an in-out box.',
    '- A bare `EN` in a pin list turns on execution control. `ORDER n` sets the execution order.',
    '- With `EN` false the block does not run that scan: a function block keeps its outputs, and a variable fed by the',
    "  block's output is not written and keeps its value. `openplc pou st <name>` prints the Structured Text the",
    '  compiler generates from the diagram: read it when the order or the gating of a write matters.',
    '- `CONNECTOR name := source` and `CONTINUATION name` carry a signal without a wire.',
    '- `a | b` is several wires into one pin, output box or connector, in the order of the wires:',
    '  `@o = OUT Lamp := @b1.Q | Manual`. The compiler joins them with OR, so it is for BOOL signals. On an input of',
    '  an extensible function (ADD, MUL, AND, OR, MUX, ...) the last wire wins instead: keep it where you read it, and',
    '  do not write it there for new logic. A pin written twice (`IN1 := a, IN1 := b`) is refused.',
    '- Text between back-ticks is carried as it is. It is how the file shows what was typed in the editor and is not',
    '  a variable, a literal or a name: an expression in a box (``IN2 := `NOT(Manual)` ``), a name with a space, or',
    '  a box left empty (``@id = IN `` ``). Keep it as you read it, or replace it with a variable; write `` \\` `` and',
    '  `\\\\` for a back-tick and a backslash inside it.',
    '',
    '## Rules',
    '',
    '- Every variable and instance is declared in the POU, or is a global the POU declares as VAR_EXTERNAL.',
    '- Lines run in the order the compiler runs them. A new element runs after the existing ones unless given an ORDER.',
    '- To change an element, edit its line and keep its id: the diagram keeps its layout.',
    '- A body that is only `(* READONLY: reason *)` and a Structured Text comment is a diagram this form cannot',
    '  express, such as a wire that starts on an output box; the reason says what. Keep that body exactly as it is.',
    '- A block whose type was deleted, or drawn with pins its type no longer has, is shown with the pins it is drawn',
    '  with. When the file is rewritten, a pin the type no longer has is refused by name: remove that pin.',
    '',
    '## Examples',
    '',
    ...examples(FBD_EXAMPLES),
  ].join('\n')
}

export function unitTestReference(): string {
  return [
    '# Unit tests',
    '',
    'Tests are Structured Text files under `/tests`, outside the project. `openplc test` compiles the project with the',
    'pending changes and runs every `.st` file there; `openplc test /tests/<file>.st` runs some. The exit code is 0',
    'when every test passes. `openplc build --check` only compiles.',
    '',
    '## Scratchpad',
    '',
    'To learn how something behaves (a library block, a conversion, a block with `EN`), write a throwaway POU and a',
    'test under `/scratch` and run `openplc scratch test`. Each file is one POU in the same text form as a project',
    'file (`.st`, `.il`, `.ld`, `.fbd`, starting with `PROGRAM`, `FUNCTION_BLOCK` or `FUNCTION`) or a file of `TEST`',
    'cases. They are built on a copy of the project, so they can use its libraries, data types and blocks, and nothing',
    "reaches the project or the user's review. With no `TEST` file the command only compiles. A scratch POU needs a",
    'name the project does not use. A test cannot declare a library block (TON, CTU...) in its own `VAR`: put the',
    'instance in a scratch function block and test that, as below.',
    '',
    '```',
    "cat > /scratch/probe.st <<'EOF'",
    'FUNCTION_BLOCK ProbeTimer',
    '  VAR_INPUT',
    '    Go : BOOL;',
    '  END_VAR',
    '  VAR_OUTPUT',
    '    Done : BOOL;',
    '  END_VAR',
    '  VAR',
    '    T : TON;',
    '  END_VAR',
    '',
    'T(IN := Go, PT := T#100ms);',
    'Done := T.Q;',
    '',
    'END_FUNCTION_BLOCK',
    'EOF',
    "cat > /scratch/probe_test.st <<'EOF'",
    "TEST 'TON starts timing on the call that sees IN true'",
    '  VAR',
    '    p : ProbeTimer;',
    '  END_VAR',
    '  p(Go := TRUE);',
    '  ASSERT_FALSE(p.Done);',
    '  ADVANCE_TIME(T#100ms);',
    '  p(Go := TRUE);',
    '  ASSERT_TRUE(p.Done);',
    'END_TEST',
    'EOF',
    'openplc scratch test',
    '```',
    '',
    '## Form',
    '',
    "- `TEST '<name>' ... END_TEST`, with its own `VAR ... END_VAR` for the instances under test.",
    '- Assertions: `ASSERT_EQ(a, b)`, `ASSERT_NEQ`, `ASSERT_TRUE(x)`, `ASSERT_FALSE(x)`, `ASSERT_GT`, `ASSERT_LT`,',
    '  `ASSERT_GE`, `ASSERT_LE`, `ASSERT_NEAR(a, b, tolerance)`.',
    '- `ADVANCE_TIME(T#100ms)` moves the clock, for timers. Call the block again afterwards so it sees the new time.',
    '- `SETUP ... END_SETUP` and `TEARDOWN ... END_TEARDOWN` run around every test of the file.',
    '',
    '## What is not tested here',
    '',
    '- C/C++ and Python blocks are not built by the test build. They run as empty stand-ins whose outputs keep their',
    '  initial values, and the run says which. Report such a block as written but not verified by a test: it is',
    '  verified in a debug session, on the simulator or on the device.',
    '- Tests never reach a device, a fieldbus or the HMI.',
    "- A test's own `VAR` takes blocks of the project and of the scratchpad, not library blocks: wrap those.",
    '- A program that declares `VAR_EXTERNAL` cannot be created by a test: the build fails on its constructor. Test',
    '  the function blocks and functions it calls, and read its own logic with `openplc pou st <name>`.',
    '',
    '## Example',
    '',
    `\`${examplePath(UNIT_TEST_EXAMPLE.pou)}\``,
    '',
    ...fenced(UNIT_TEST_EXAMPLE.pou.text),
    `\`/tests/${UNIT_TEST_EXAMPLE.fileName}\``,
    '',
    ...fenced(UNIT_TEST_EXAMPLE.test),
  ].join('\n')
}

export function limitsReference(): string {
  return [
    '# What this editor does not have',
    '',
    'Say so when asked for one of these; do not imitate it with something else without telling the user.',
    '',
    '- Sequential Function Chart (SFC). Write the sequence as a state machine in Structured Text or Ladder.',
    '- Subrange types (`INT (0..100)`). Use the base type and check the range in code.',
    '- EtherNet/IP and PROFINET: the editor has no settings for them. Modbus (TCP and RTU), EtherCAT, S7comm and',
    '  OPC UA are configured with the openplc commands.',
    '',
    '# What the user does, not the shell',
    '',
    '- Building for a device, uploading, starting and stopping a PLC.',
    '- Adding an ESI file or a library file to the editor, and installing a board package.',
    '- Saving the project, version control, and accepting or rejecting the changes you propose.',
    '',
  ].join('\n')
}
