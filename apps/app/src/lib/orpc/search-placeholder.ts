import { hashKey, type QueryKey, type QueryMeta } from "@tanstack/react-query";

/**
 * Query options that keep a searched list's rows while another search of the
 * same list loads, so a row pressed then stays mounted and takes its click.
 * `unsearchedKey` is the list's key without its search; another list starts empty.
 */
export const keepWhileSearching = <
	TOptions extends {
		queryKey: QueryKey;
	},
>(
	options: TOptions,
	unsearchedKey: QueryKey,
) => {
	const list = hashKey(unsearchedKey);
	return {
		...options,
		meta: {
			list,
		},
		placeholderData: <TData>(
			previousData: TData | undefined,
			previousQuery:
				| {
						meta: QueryMeta | undefined;
				  }
				| undefined,
		) => (previousQuery?.meta?.list === list ? previousData : undefined),
	};
};
