import { Link } from 'react-router-dom';

const Footer = () => {
  return (
    <footer
      className="border-t border-gray-200 bg-background py-3 px-4"
      style={{ position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 9999 }}
    >
      <div className="container mx-auto flex justify-center gap-9 text-sm text-muted-foreground">
        <Link to="/rules" className="hover:text-foreground transition-colors">Help</Link>
        <Link to="/about" className="hover:text-foreground transition-colors">About</Link>
        <a href="https://github.com/Dynosol/fish" className="hover:text-foreground transition-colors">GitHub</a>
      </div>
    </footer>
  );
};

export default Footer;
