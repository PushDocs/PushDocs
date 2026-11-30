const router = {
  refresh: () => window.dispatchEvent(new Event("fixture:refresh")),
  push: (href: string) => window.history.pushState({}, "", href),
};

export const useRouter = () => router;
export const usePathname = () => window.location.pathname;
