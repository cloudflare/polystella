import { Button, DropdownMenu } from "@cloudflare/kumo";
import { useState } from "react";

const LANGUAGES = ["Portuguese", "French", "Japanese"];

export function LanguageMenu() {
  const [language, setLanguage] = useState("Portuguese");
  return (
    <>
      <DropdownMenu>
        <DropdownMenu.Trigger render={<Button variant="secondary">Choose language</Button>} />
        <DropdownMenu.Content>
          {LANGUAGES.map((name) => (
            <DropdownMenu.Item key={name} onClick={() => setLanguage(name)}>
              {name}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu>
      <p role="status">Chosen language: {language}</p>
    </>
  );
}
