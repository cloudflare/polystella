import { Sidebar } from "@cloudflare/kumo";

// The sidebar parts share React context, which only reaches them when one component tree renders them all.
export function SampleSidebar() {
  return (
    <Sidebar.Provider className="min-h-0! md:w-auto md:shrink-0" collapsible="none">
      {/* Without `group/sidebar`, Kumo's non-collapsing sidebar draws group labels with no height. */}
      <Sidebar className="group/sidebar max-md:w-full! max-md:max-w-none! max-md:min-w-0!">
        <Sidebar.Content>
          <Sidebar.Group>
            <Sidebar.GroupLabel>Sample projects</Sidebar.GroupLabel>
            <Sidebar.Menu>
              <Sidebar.MenuItem>
                <Sidebar.MenuButton active>Bookshop</Sidebar.MenuButton>
              </Sidebar.MenuItem>
              <Sidebar.MenuItem>
                <Sidebar.MenuButton>Seed catalogue</Sidebar.MenuButton>
              </Sidebar.MenuItem>
            </Sidebar.Menu>
          </Sidebar.Group>
        </Sidebar.Content>
      </Sidebar>
    </Sidebar.Provider>
  );
}
