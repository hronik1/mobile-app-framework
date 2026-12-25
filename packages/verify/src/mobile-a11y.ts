import { resolve } from "node:path";
import ts from "typescript";

const PRESSABLES = new Set(["Pressable", "TouchableHighlight", "TouchableNativeFeedback", "TouchableOpacity", "TouchableWithoutFeedback"]);
const REQUIRED = ["accessibilityRole", "accessibilityLabel"];
const SKIPPED = /(^|\/)(node_modules|dist|\.expo)\//;

function pressableNames(source: ts.SourceFile): Set<string> {
	const names = new Set(PRESSABLES);
	for (const statement of source.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const bindings = statement.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const { name, propertyName } of bindings.elements) {
			if (propertyName && PRESSABLES.has(propertyName.text)) names.add(name.text);
		}
	}
	return names;
}

function isEmpty(value: ts.JsxAttributeValue | undefined): boolean {
	if (!value) return true;
	if (ts.isStringLiteral(value)) return value.text.trim() === "";
	if (!ts.isJsxExpression(value)) return false;
	const inner = value.expression;
	if (!inner) return true;
	if (ts.isStringLiteralLike(inner)) return inner.text.trim() === "";
	return inner.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(inner) && inner.text === "undefined");
}

function missing(element: ts.JsxOpeningLikeElement): string[] {
	const present = new Set(
		element.attributes.properties
			.filter(ts.isJsxAttribute)
			.filter((attribute) => !isEmpty(attribute.initializer))
			.map((attribute) => attribute.name.getText()),
	);
	return REQUIRED.filter((name) => !present.has(name));
}

function disablesScaling(node: ts.Node): boolean {
	const isFalse = (value: ts.Node | undefined) => value?.kind === ts.SyntaxKind.FalseKeyword;
	if (ts.isJsxAttribute(node)) {
		const value = node.initializer;
		return node.name.getText() === "allowFontScaling" && !!value && ts.isJsxExpression(value) && isFalse(value.expression);
	}
	if (ts.isPropertyAssignment(node)) return node.name.getText() === "allowFontScaling" && isFalse(node.initializer);
	if (ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left)) {
		return node.left.name.text === "allowFontScaling" && isFalse(node.right);
	}
	return false;
}

export function findViolations(fileName: string, text: string): string[] {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	const names = pressableNames(source);
	const violations: string[] = [];
	const report = (node: ts.Node, message: string) => {
		const { line } = source.getLineAndCharacterOfPosition(node.getStart());
		violations.push(`${fileName}:${line + 1} ${message}`);
	};
	const visit = (node: ts.Node) => {
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const tag = node.tagName.getText();
			if (names.has(tag.split(".").at(-1) ?? tag)) {
				for (const name of missing(node)) report(node, `<${tag}> needs ${name}`);
			}
		}
		if (disablesScaling(node)) report(node, "allowFontScaling={false} stops text following the system font size");
		ts.forEachChild(node, visit);
	};
	visit(source);
	return violations;
}

export async function checkMobile(root: string): Promise<{ files: number; violations: string[] }> {
	const violations: string[] = [];
	let files = 0;
	for await (const path of new Bun.Glob("**/*.tsx").scan({ cwd: `${root}/mobile` })) {
		if (SKIPPED.test(path)) continue;
		files += 1;
		violations.push(...findViolations(`mobile/${path}`, await Bun.file(`${root}/mobile/${path}`).text()));
	}
	if (files === 0) violations.push("no .tsx files found under mobile/");
	return { files, violations: violations.sort() };
}

if (import.meta.main) {
	const { violations } = await checkMobile(resolve(import.meta.dir, "../../.."));
	for (const violation of violations) console.error(violation);
	process.exit(violations.length > 0 ? 1 : 0);
}
