import { describe, expect, it } from 'vitest';
import { compile } from '../src';
import { lower, optimize, templateCount } from './utils';

function inlined(code: string): string {
  // `<Show>` stays, so the tests can see where inlining puts its children.
  return optimize(code, { fold: false, conditionals: false });
}

describe('component inlining', () => {
  it('merges a component into the template that uses it', () => {
    const code = `
function Title(props) {
  return <h1 class="title">{props.label}</h1>;
}
export function App() {
  return <main><Title label="Hello" /><p>body</p></main>;
}
`;
    expect(inlined(code)).toBe(`

export function App() {
  return <main><h1 class="title">Hello</h1><p>body</p></main>;
}
`);
    expect(templateCount(code)).toBe(2);
    expect(templateCount(inlined(code))).toBe(1);
    expect(lower(inlined(code))).toContain('_$template(`<main><h1 class=title>Hello</h1><p>body`)');
  });

  it('inlines arrow function components', () => {
    const code = `
const Badge = (props) => <span class="badge">{props.count}</span>;
export const App = () => <div><Badge count={count()} /></div>;
`;
    expect(inlined(code)).toBe(`

export const App = () => <div><span class="badge">{count()}</span></div>;
`);
  });

  it('substitutes a dynamic prop at every read, like a getter', () => {
    const code = `
function Pair(props) {
  return <p title={props.value}>{props.value}</p>;
}
export function App() {
  return <Pair value={store.value} />;
}
`;
    expect(inlined(code)).toContain('<p title={store.value}>{store.value}</p>');
  });

  it('adds parentheses where the read sits inside a larger expression', () => {
    const code = `
function Link(props) {
  return <a href={props.url.href} title={new props.Title()}>{props.label}</a>;
}
export function App() {
  return <Link url={a ?? b} Title={pick()} label={x || y} />;
}
`;
    expect(inlined(code)).toContain('<a href={(a ?? b).href} title={new (pick())()}>{x || y}</a>');
  });

  it('turns a missing prop into undefined and a bare one into true', () => {
    const code = `
function Check(props) {
  return <input checked={props.checked} disabled={props.disabled} />;
}
export function App() {
  return <form><Check checked /></form>;
}
`;
    expect(inlined(code)).toContain('<form><input checked={true} disabled={void 0} /></form>');
  });

  it('splices children into the component body', () => {
    const code = `
function Card(props) {
  return <section class="card">{props.children}</section>;
}
export function App() {
  return <Card><h2>Title</h2><p>Text</p></Card>;
}
`;
    expect(inlined(code)).toContain(
      'return <section class="card"><h2>Title</h2><p>Text</p></section>;',
    );
    expect(templateCount(inlined(code))).toBe(1);
  });

  it('splices a JSX prop into the component body', () => {
    const code = `
function Layout(props) {
  return <div>{props.header}<main>{props.children}</main></div>;
}
export function App() {
  return <Layout header={<h1>Site</h1>}>content</Layout>;
}
`;
    expect(inlined(code)).toContain('return <div><h1>Site</h1><main>content</main></div>;');
  });

  it('keeps text around spliced children apart', () => {
    const code = `
function Label(props) {
  return <span>Hi {props.children}!</span>;
}
export function App() {
  return <Label>
    there
  </Label>;
}
`;
    const output = inlined(code);
    expect(output).toContain('<span>Hi \n    there\n  {}!</span>');
    expect(lower(output)).toContain('_$template(`<span>Hi there!`)');
    expect(lower(code)).toContain('Hi <!$><!/>!');
  });

  it('removes a read of missing children', () => {
    const code = `
function Box(props) {
  return <div>{props.children}</div>;
}
export function App() {
  return <Box />;
}
`;
    expect(inlined(code)).toContain('return <div></div>;');
  });

  it('moves statements into the host component', () => {
    const code = `
function Counter(props) {
  const [count, setCount] = createSignal(props.initial);
  return <button onClick={() => setCount(count() + 1)}>{count()}</button>;
}
export function App() {
  const count = 10;
  return <div><Counter initial={count} /></div>;
}
`;
    expect(inlined(code)).toBe(`

export function App() {
  const count = 10;
  const [count$1, setCount$1] = createSignal(count);
  return <div><button onClick={() => setCount$1(count$1() + 1)}>{count$1()}</button></div>;
}
`);
  });

  it('turns an arrow function host into a block', () => {
    const code = `
const Timer = () => {
  onSettled(start);
  return <time />;
};
export const App = () => <p><Timer /></p>;
`;
    expect(inlined(code)).toBe(`

export const App = () => { onSettled(start); return <p><time /></p>; };
`);
  });

  it('splices the children of a fragment root into the element that holds the call', () => {
    // Solid's JSX transform only takes a fragment at the top of an expression.
    const code = `
function Prompt(props) {
  return <><label for={props.id}>{props.text}</label><p>hint</p></>;
}
export function Form(props) {
  return <form><Prompt id="a" text={props.q} /><input id="a" /></form>;
}
`;
    expect(inlined(code)).toBe(`

export function Form(props) {
  return <form><label for="a">{props.q}</label><p>hint</p><input id="a" /></form>;
}
`);
    expect(() => lower(inlined(code))).not.toThrow();
    expect(() => lower(inlined(code), 'ssr')).not.toThrow();
  });

  it('keeps the call when a fragment root starts or ends with text', () => {
    // Spliced into the element, that text would join the text around the
    // call, and JSX would collapse the joined run differently.
    const code = `
function Label() {
  return <>
    hello
  </>;
}
export function Form() {
  return <p>a<Label />b</p>;
}
`;
    const output = optimize(code, { fold: false, conditionals: false, alwaysInline: true });
    expect(output).toContain('<Label />');
    expect(
      compile(code, {
        sourceMap: false,
        fold: false,
        conditionals: false,
        alwaysInline: true,
        report: true,
      }).skipped,
    ).toContainEqual({ pass: 'inline', reason: 'fragment-text', name: 'Label' });

    // Spaces with no line break are kept text too.
    const spaced = `
function Pair() {
  return <> <b>x</b> </>;
}
export function App() {
  return <div>
    <Pair />
  </div>;
}
`;
    expect(optimize(spaced, { fold: false, conditionals: false, alwaysInline: true })).toContain(
      '<Pair />',
    );
  });

  it('keeps a fragment root where the call is the whole expression', () => {
    const code = `
function Pair() {
  return <><dt>a</dt><dd>b</dd></>;
}
export const List = () => <Pair />;
`;
    expect(inlined(code)).toBe(`

export const List = () => <><dt>a</dt><dd>b</dd></>;
`);
  });

  it('waits for statements moved into a callback inside another call', () => {
    // The inner call moves its statements into the <For> callback, which sits in the outer
    // call's children. The outer call is copied in the next pass, once that callback holds them.
    const code = `
import { createUniqueId, For } from 'solid-js';
function Section(props) {
  const id = createUniqueId();
  return <section aria-labelledby={id}><h3 id={id}>{props.title}</h3><div>{props.children}</div></section>;
}
export function Parts(props) {
  return (
    <Section title="Outer">
      <For each={props.items}>{(item) => (<Section title={item.name}><p>inner</p></Section>)}</For>
    </Section>
  );
}
`;
    const output = optimize(code, { fold: false, conditionals: false, alwaysInline: true });
    expect(output).not.toContain('<Section');
    expect(output).toContain('(item) => { const id$');
    expect(() => lower(output)).not.toThrow();
    expect(() => lower(output, 'ssr')).not.toThrow();
  });

  it('waits for statements moved into a return inside another call', () => {
    const code = `
import { createUniqueId, For } from 'solid-js';
function Section(props) {
  const id = createUniqueId();
  return <section aria-labelledby={id}>{props.children}</section>;
}
export function Parts(props) {
  return (
    <Section>
      <For each={props.items}>{(item) => {
        const label = item.name;
        return <Section><p>{label}</p></Section>;
      }}</For>
    </Section>
  );
}
`;
    const output = optimize(code, { fold: false, conditionals: false, alwaysInline: true });
    expect(output).not.toContain('<Section');
    expect(() => lower(output)).not.toThrow();
  });

  it('moves statements to the return that holds the call', () => {
    const code = `
function First(props) {
  const [first, setFirst] = createSignal(props.initial);
  return <button onClick={() => setFirst(1)}>{first()}</button>;
}
function Second(props) {
  const [second, setSecond] = createSignal(props.initial);
  return <button onClick={() => setSecond(2)}>{second()}</button>;
}
export function App(props) {
  if (props.first) {
    return <div><First initial={0} /></div>;
  }
  return <p><Second initial={0} /></p>;
}
`;
    expect(inlined(code)).toBe(`


export function App(props) {
  if (props.first) {
    const [first$1, setFirst$1] = createSignal(0);
    return <div><button onClick={() => setFirst$1(1)}>{first$1()}</button></div>;
  }
  const [second$1, setSecond$1] = createSignal(0);
  return <p><button onClick={() => setSecond$1(2)}>{second$1()}</button></p>;
}
`);
  });

  it('moves statements to the switch case that holds the call', () => {
    const code = `
function First() {
  onSettled(first);
  return <hr />;
}
function Second() {
  onSettled(second);
  return <br />;
}
export function App(props) {
  switch (props.kind) {
    case 1:
      return <div><First /></div>;
    default:
      return <p><Second /></p>;
  }
}
`;
    expect(inlined(code)).toBe(`


export function App(props) {
  switch (props.kind) {
    case 1:
      onSettled(first);
      return <div><hr /></div>;
    default:
      onSettled(second);
      return <p><br /></p>;
  }
}
`);
  });

  it('only moves statements where the component is created once per host run', () => {
    const code = `
function Item(props) {
  const label = format(props.value);
  return <li>{label}</li>;
}
export function App() {
  return <ul><Show when={ready()}><Item value={1} /></Show></ul>;
}
`;
    expect(inlined(code)).toBe(code);
  });

  it('moves statements into the callbacks Solid runs once per item or value', () => {
    const imports =
      "import { For, Match, Repeat, Show } from 'solid-js';\nimport { render } from '@solidjs/web';\n";
    const row = `function Row(props) {
  const [on, setOn] = createSignal(false);
  return <li onClick={() => setOn(!on())}>{props.name}</li>;
}
`;
    // Five copies of `Row` are larger than five calls, so the size estimate is skipped.
    const output = optimize(
      `${imports}${row}export function App(props) {
  return (
    <ul>
      <For each={props.items}>{(item) => <Row name={item.name} />}</For>
      <Repeat count={3}>{(index) => <Row name={index} />}</Repeat>
      <Show when={props.user}>{(user) => <Row name={user().name} />}</Show>
      <Match when={props.user}>{(user) => <Row name={user().name} />}</Match>
    </ul>
  );
}
render(() => <Row name="root" />, document.body);
`,
      { fold: false, alwaysInline: true },
    );
    expect(output).not.toContain('<Row');
    expect(output).toContain(
      '{(item) => { const [on$1, setOn$1] = createSignal(false); return <li onClick={() => setOn$1(!on$1())}>{item.name}</li>; }}',
    );
    expect(output).toContain(
      'render(() => { const [on$5, setOn$5] = createSignal(false); return <li onClick={() => setOn$5(!on$5())}>root</li>; }, document.body);',
    );
  });

  it('ends a moved statement that has no semicolon', () => {
    const code = `
const Timer = () => {
  onSettled(start)
  return <time />
}
export const App = () => <p><Timer /></p>
`;
    expect(inlined(code)).toBe(`

export const App = () => { onSettled(start); return <p><time /></p>; }
`);
  });

  it('keeps moved statements apart when the next one starts with a parenthesis', () => {
    const code = `
function Start() {
  const stop = begin()
  return <time>{stop}</time>
}
function Stop() {
  (stop || start)()
  return <b />
}
export function App() {
  return <p><Start /><Stop /></p>
}
`;
    expect(inlined(code)).toBe(`


export function App() {
  const stop$1 = begin();
  (stop || start)();
  return <p><time>{stop$1}</time><b /></p>
}
`);
  });

  it('keeps statements out of callbacks that are not run once per creation', () => {
    const imports = "import { Show } from 'solid-js';\n";
    const code = `${imports}function Item(props) {
  const label = format(props.value);
  return <li>{label}</li>;
}
export function App() {
  return (
    <ul>
      <Show when={ready()}>{() => <Item value={1} />}</Show>
      <Show when={ready()} fallback={<Item value={2} />}>{(value) => <b>{value()}</b>}</Show>
      {list.map((value) => <Item value={value} />)}
      <Other>{(value) => <Item value={value} />}</Other>
    </ul>
  );
}
`;
    expect(inlined(code)).toBe(code);
  });

  it('forwards a ref from the call site to the element the component gives it to', () => {
    const output = inlined(`function Field(props) {
  return <label><input ref={props.ref} /><b ref={props.ref} /></label>;
}
function Plain() {
  return <i />;
}
export function App() {
  let el;
  return <main><Field ref={el} /><Field ref={[(e) => use(e), el]} /><Plain ref={el} /></main>;
}
`);
    // A ref read twice stays the name, so each element sets it, as the component's ref did.
    expect(output).toContain('<label><input ref={el} /><b ref={el} /></label>');
    expect(output).toContain(
      '<label><input ref={[(e) => use(e), el]} /><b ref={[(e) => use(e), el]} /></label>',
    );
    // A component that never applies the ref drops it.
    expect(output).toContain('<i />');
  });

  it('forwards a ref array with empty entries', () => {
    const output = inlined(`import { untrack } from 'solid-js';
function Field(props) {
  return <input ref={props.ref} />;
}
export function App() {
  return <main><Field ref={[setA, void 0]} /><Field ref={[setB, untrack(() => setC)]} /></main>;
}
`);
    // Solid skips an empty entry, and runs the whole ref untracked.
    expect(output).toContain(
      '<main><input ref={[setA, void 0]} /><input ref={[setB, untrack(() => setC)]} /></main>',
    );
  });

  it('keeps a call site whose ref array runs other code', () => {
    const code = `
function Field(props) {
  return <input ref={props.ref} />;
}
export function App() {
  return <main><Field ref={[setA, pick()]} /></main>;
}
`;
    expect(inlined(code)).toBe(code);
  });

  it('inlines the calls of an alias, and removes the alias with the component', () => {
    const output = inlined(`function CardRoot(props) {
  return <section class="card">{props.children}</section>;
}
const Card = CardRoot;
export function App() {
  return <main><Card>hi</Card></main>;
}
`);
    expect(output).toContain('<main><section class="card">hi</section></main>');
    expect(output).not.toContain('CardRoot');
    expect(output).not.toContain('Card =');
  });

  it('keeps a component that an exported alias names', () => {
    const output = inlined(`function CardRoot(props) {
  return <section class="card">{props.children}</section>;
}
export const Card = CardRoot;
export function App() {
  return <main><Card>hi</Card></main>;
}
`);
    expect(output).toContain('<main><section class="card">hi</section></main>');
    expect(output).toContain('function CardRoot(props)');
    expect(output).toContain('export const Card = CardRoot;');
  });

  it('inlines the components it is told to, whatever their size', () => {
    const code = `
function Field(props) {
  const [focused, setFocused] = createSignal(false);
  const [touched, setTouched] = createSignal(false);
  return <label class={focused() ? 'field focused' : touched() ? 'field touched' : 'field'}>{props.label}<input onFocus={() => setFocused(true)} onBlur={() => setTouched(true)} placeholder="Type something here, then press enter to save it" /></label>;
}
export function App() {
  return <form><Field label="a" /><Field label="b" /><Field label="c" /><Field label="d" /><Field label="e" /><Field label="f" /></form>;
}
`;
    expect(inlined(code)).toContain('<Field label="a" />');
    const forced = optimize(code, { fold: false, alwaysInlineComponents: ['Field'] });
    expect(forced).not.toContain('<Field');
    expect(forced).not.toContain('function Field');
  });

  it('stores a static prop that is read more than once', () => {
    const code = `
function Button(props) {
  return <button onClick={props.onClick} onFocus={props.onClick} />;
}
export function App() {
  return <div><Button onClick={() => save()} /></div>;
}
`;
    expect(inlined(code)).toContain('const onClick$1 = () => save();');
    expect(inlined(code)).toContain('<button onClick={onClick$1} onFocus={onClick$1} />');
  });

  it('substitutes a static prop read once without storing it', () => {
    const code = `
function Button(props) {
  return <button onClick={props.onClick} />;
}
export const App = () => <div><Button onClick={() => save()} /></div>;
`;
    expect(inlined(code)).toContain('<div><button onClick={() => save()} /></div>');
  });

  it('renames bindings so they cannot capture the call site', () => {
    const code = `
function Greeting(props) {
  const { first, last = 'Doe' } = props.user;
  const full = { first };
  return <p>{props.prefix} {full.first} {last}</p>;
}
export function App() {
  const first = 'x';
  return <div><Greeting user={user()} prefix={first} /></div>;
}
`;
    const output = inlined(code);
    expect(output).toContain("const { first: first$1, last: last$1 = 'Doe' } = user();");
    expect(output).toContain('const full$1 = { first: first$1 };');
    expect(output).toContain('<p>{first} {full$1.first} {last$1}</p>');
  });

  it('chains through components that use other components', () => {
    const code = `
const Icon = (props) => <i class={props.name} />;
const Button = (props) => <button><Icon name={props.icon} />{props.children}</button>;
export const App = () => <nav><Button icon="home">Home</Button></nav>;
`;
    const output = inlined(code);
    expect(output).toContain('<nav><button><i class="home" />Home</button></nav>');
    expect(output).not.toContain('Icon');
    expect(output).not.toContain('Button');
    expect(templateCount(output)).toBe(1);
  });

  it('inlines a call nested in another call after the component it calls settles', () => {
    // `Card` is ready first, but `Counter` sits inside it and waits on `Button`.
    const code = `
const Icon = (props) => <i class={props.name} />;
const Button = (props) => <button><Icon name={props.icon} />{props.children}</button>;
function Counter(props) {
  const [count, setCount] = createSignal(props.start);
  return <p>{count()} <Button icon="plus">Add</Button></p>;
}
const Card = (props) => <section>{props.children}</section>;
export function Home() {
  return <Card><Counter start={0} /></Card>;
}
`;
    const output = inlined(code);
    expect(output).toContain('const [count$1, setCount$1] = createSignal(0);');
    expect(output).toContain(
      'return <section><p>{count$1()} <button><i class="plus" />Add</button></p></section>;',
    );
    expect(templateCount(output)).toBe(1);
  });

  it('inlines a TypeScript component with expression statements', () => {
    // TypeScript's AST marks every expression statement with `directive: null`.
    const code = `
import { onSettled } from 'solid-js';
function Box(props: { label: string }) {
  onSettled(() => log(props.label));
  return <div>{props.label}</div>;
}
export function App() {
  return <main><Box label="a" /></main>;
}
`;
    const output = optimize(code, { fold: false, filename: 'app.tsx' });
    expect(output).not.toContain('function Box');
    expect(output).toContain('<main><div>a</div></main>');
  });

  it('waits for a component whose body still has calls to inline', () => {
    // `Counter` waits on `Button`, so `Home` has to wait on `Counter`. Copying
    // `Home` into the fallback early would carry `<Counter />` to a place its
    // statements can never move out of.
    const code = `
import { createSignal, Show } from 'solid-js';
const Icon = (props) => <i class={props.name} />;
const Button = (props) => <button><Icon name={props.icon} />{props.children}</button>;
function Counter(props) {
  // Options keep the signal, so the body still has a statement.
  const [count] = createSignal(props.start, { name: 'count' });
  return <p>{count()}<Button icon="plus">Add</Button></p>;
}
const Card = (props) => <section>{props.children}</section>;
function Home() {
  return <Card><Counter start={0} /></Card>;
}
export function App() {
  return <main><Show when={ready()} fallback={<Home />}>ready</Show></main>;
}
`;
    const output = inlined(code);
    expect(output).not.toContain('function Counter');
    expect(output).toContain('fallback={<Home />}');
    expect(output).toContain("const [count$1] = createSignal(0, { name: 'count' });");
    expect(output).toContain(
      '<section><p>{count$1()}<button><i class="plus" />Add</button></p></section>',
    );
  });

  it('keeps the declaration of a component used elsewhere', () => {
    const code = `
export function Title(props) {
  return <h1>{props.text}</h1>;
}
const Other = (props) => <h2>{props.text}</h2>;
render(Other);
export const App = () => <div><Title text="a" /><Other text="b" /></div>;
`;
    const output = inlined(code);
    expect(output).toContain('export function Title(props)');
    expect(output).toContain('const Other = (props)');
    expect(output).toContain('<div><h1>a</h1><h2>b</h2></div>');
  });

  it('bails on shapes it cannot keep equivalent', () => {
    const cases = [
      // The props object escapes.
      `function A(props) { use(props); return <div />; }\nexport const App = () => <A x={1} />;`,
      // Destructured props.
      `function A({ x }) { return <div>{x}</div>; }\nexport const App = () => <A x={1} />;`,
      // A prop is written.
      `function A(props) { props.x = 2; return <div />; }\nexport const App = () => <A x={1} />;`,
      // The call site spreads props, or passes a ref the component does more with than forward.
      `function A(props) { return <div>{props.x}</div>; }\nexport const App = () => <A {...rest} />;`,
      `function A(props) { return <div ref={props.ref} />; }\nexport const App = () => <A ref={make()} />;`,
      `function A(props) { return <div ref={(e) => props.ref(e)} />; }\nexport const App = () => <A ref={el} />;`,
      // More than one return.
      `function A(props) { if (props.x) return <b />; return <i />; }\nexport const App = () => <A x={1} />;`,
      // The component renders itself.
      `function A(props) { return <div><A /></div>; }\nexport const App = () => <A />;`,
      // It uses \`this\`.
      `function A(props) { return <div>{this.x}</div>; }\nexport const App = () => <A />;`,
      // A name it uses is shadowed at the call site.
      `const label = "a";\nconst A = () => <b>{label}</b>;\nexport function App() { const label = "b"; return <A />; }`,
      // It reads an inherited property.
      `function A(props) { return <div>{props.toString}</div>; }\nexport const App = () => <A />;`,
    ];
    for (const code of cases) {
      expect(inlined(code)).toBe(code);
    }
  });

  it('keeps a component declared somewhere other than the top level', () => {
    const code = `
export function App() {
  const Inner = (props) => <b>{props.x}</b>;
  return <Inner x={1} />;
}
`;
    expect(inlined(code)).toBe(code);
  });
});

describe('inlining with folding', () => {
  it('folds control flow that a constant prop decides', () => {
    const code = `
function Panel(props) {
  return (
    <section>
      <Show when={props.open} fallback={<p>closed</p>}>
        <p>open</p>
      </Show>
    </section>
  );
}
export function App() {
  return <main><Panel open={false} /></main>;
}
`;
    const output = optimize(code);
    expect(output).not.toContain('Show');
    expect(output).not.toContain('open</p>');
    expect(lower(output)).toContain('_$template(`<main><section><p>closed`)');
  });

  it('inlines a component once folding leaves its declarations unread', () => {
    const code = `
const BIG = false;
function Card() {
  let size = 'sm';
  if (BIG) size = 'lg';
  return <div class={size}>card</div>;
}
function Plain() {
  const size = 'sm';
  return <div class={size}>plain</div>;
}
export const App = (props) => <Show when={props.on} fallback={<Card />}><Plain /></Show>;
`;
    const output = optimize(code, { alwaysInline: true });
    expect(output).not.toContain('<Card');
    expect(output).not.toContain('<Plain');
    expect(output).toContain('<div class="sm">card</div>');
    expect(output).toContain('<div class="sm">plain</div>');
  });
});
