import { afterEach, describe, expect, test } from "bun:test";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { keepWhileSearching } from "./search-placeholder";

/** Answers wait until the test releases them. */
let gate: Promise<void> | undefined;

const readList = async (list: string, search: string | undefined) => {
	await gate;
	return [
		`${list}:${search ?? "all"}`,
	];
};

const listOptions = (list: string, search?: string) => ({
	queryKey: [
		"receivers",
		{
			list,
			search,
		},
	],
	queryFn: () => readList(list, search),
});

const renderList = () => {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
			},
		},
	});
	return renderHook<
		ReturnType<typeof useQuery<string[]>>,
		{
			list: string;
			search?: string;
		}
	>(
		({ list, search }) =>
			useQuery(
				keepWhileSearching(
					listOptions(list, search),
					listOptions(list).queryKey,
				),
			),
		{
			initialProps: {
				list: "a",
			},
			wrapper: ({ children }) => (
				<QueryClientProvider client={client}>{children}</QueryClientProvider>
			),
		},
	);
};

afterEach(() => {
	cleanup();
	gate = undefined;
});

describe("keepWhileSearching", () => {
	test("another search of the same list keeps its rows until it answers", async () => {
		const { result, rerender } = renderList();
		await waitFor(() =>
			expect(result.current.data).toEqual([
				"a:all",
			]),
		);

		let release: () => void = () => undefined;
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		rerender({
			list: "a",
			search: "x",
		});
		expect(result.current.isPlaceholderData).toBe(true);
		expect(result.current.data).toEqual([
			"a:all",
		]);

		release();
		await waitFor(() =>
			expect(result.current.data).toEqual([
				"a:x",
			]),
		);
	});

	test("another list starts empty", async () => {
		const { result, rerender } = renderList();
		await waitFor(() =>
			expect(result.current.data).toEqual([
				"a:all",
			]),
		);

		gate = new Promise<void>(() => undefined);
		rerender({
			list: "b",
			search: "x",
		});
		expect(result.current.isPlaceholderData).toBe(false);
		expect(result.current.data).toBeUndefined();
	});
});
