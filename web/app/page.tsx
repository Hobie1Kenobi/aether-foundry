import { DeskCards } from "@/components/DeskCards";

// ISR: render at most once per 5 min per region. Fast Origin Transfer cost control.
export const revalidate = 300;

export default function DeskPage() {
  return (
    <main>
      <DeskCards />
      <footer style={{ marginTop: "2rem" }} className="muted">
        Aether Foundry · XRPL Testnet desk · does not sign · x402 pay-to W3 ·{" "}
        <a href="/demo">Demo</a> · <a href="/net">Net chat</a> ·{" "}
        <a href="/wall">Wall of Change</a> · <a href="/missions">Missions</a>
      </footer>
    </main>
  );
}
